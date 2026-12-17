import { create } from "zustand";
import { toast } from "sonner";
import { openUrl } from "@tauri-apps/plugin-opener";
import { t } from "@/lib/i18n";
import { log } from "@/lib/logger";
import { tauriApi } from "@/lib/tauri";
import {
  hfProblemMessage,
  parseHfProblem,
  signInFailureMessage,
  SIGNED_OUT,
  type HfAccountStatus,
  type HfProblem,
} from "@/lib/huggingface";

/**
 * Who is signed in to Hugging Face, and the two actions that change it.
 *
 * Nothing here is persisted: the backend owns the account (the token lives in
 * the Keychain) and this is a view of it, refreshed on demand and by the
 * `hf-account-changed` event.
 */
interface HfAccountStore {
  status: HfAccountStatus;
  /** The status has been read at least once this session. */
  loaded: boolean;
  /** The browser is open and the app is waiting for the answer. */
  signingIn: boolean;

  /** Take a status the backend reported (a command's answer, or the event). */
  apply: (status: HfAccountStatus) => void;
  load: () => Promise<void>;
  /** Open the browser and wait. Resolves `true` when signed in. Failures are
   *  shown here; a cancel is silent. */
  signIn: () => Promise<boolean>;
  cancelSignIn: () => void;
  signOut: () => Promise<void>;
}

/** A status from outside this module is only taken when it is one. */
function isStatus(value: unknown): value is HfAccountStatus {
  if (typeof value !== "object" || value === null) return false;
  const status = value as Partial<HfAccountStatus>;
  return typeof status.configured === "boolean" && typeof status.signedIn === "boolean";
}

export const useHfAccountStore = create<HfAccountStore>((set, get) => ({
  status: SIGNED_OUT,
  loaded: false,
  signingIn: false,

  apply: (status) => {
    if (isStatus(status)) set({ status, loaded: true });
  },

  load: async () => {
    try {
      const status = await tauriApi.hfAccountStatus();
      set(isStatus(status) ? { status, loaded: true } : { loaded: true });
    } catch (error) {
      log.warn("huggingface", "Could not read the Hugging Face account", error);
      set({ loaded: true });
    }
  },

  signIn: async () => {
    if (get().signingIn) return false;
    set({ signingIn: true });
    try {
      const status = await tauriApi.hfSignIn();
      if (!isStatus(status)) return false;
      set({ status, loaded: true });
      if (status.signedIn) {
        toast.success(t("hf.signIn.done", { username: status.username ?? "" }));
      }
      return status.signedIn;
    } catch (error) {
      const message = signInFailureMessage(error);
      if (message) toast.error(message);
      return false;
    } finally {
      set({ signingIn: false });
    }
  },

  cancelSignIn: () => {
    tauriApi.hfSignInCancel().catch((error: unknown) => {
      log.warn("huggingface", "Could not cancel the sign-in", error);
    });
  },

  signOut: async () => {
    try {
      const status = await tauriApi.hfSignOut();
      if (isStatus(status)) set({ status, loaded: true });
    } catch (error) {
      log.warn("huggingface", "Could not sign out of Hugging Face", error);
      toast.error(t("hf.signOut.failed"));
    }
  },
}));

/** Put the problem on screen, with the action that gets past it. */
function presentHfProblem(problem: HfProblem, retry?: () => void): void {
  const { status } = useHfAccountStore.getState();
  const message = hfProblemMessage(problem, status);

  if (problem.kind === "sign-in-required" && status.configured) {
    toast.error(message, {
      action: {
        label: t("hf.signIn.button"),
        onClick: () => {
          useHfAccountStore
            .getState()
            .signIn()
            .then((signedIn) => {
              if (signedIn) retry?.();
            })
            .catch(() => {
              // `signIn` reports its own failures and does not reject.
            });
        },
      },
    });
    return;
  }

  if (problem.kind === "access-required" && problem.url) {
    const page = problem.url;
    toast.error(message, {
      action: {
        label: t("hf.problem.openModelPage"),
        onClick: () => {
          openUrl(page).catch((error: unknown) => {
            log.warn("huggingface", "Could not open the model page", error);
          });
        },
      },
    });
    return;
  }

  toast.error(message);
}

/**
 * Show a failed download, search or lookup that Hugging Face refused for an
 * account reason, with the one action that gets past it. Returns `false` when
 * the failure is something else, so the caller shows its own message.
 *
 * The account is read again first. The failure may be the first the app
 * hears of the account this session (a speech model downloaded before the
 * Local AI settings were ever opened), and it may be the very request on
 * which the backend found the sign-in rejected. Reading it is local and
 * cheap, and `load` never rejects.
 *
 * `retry` runs after a sign-in that this toast started and that succeeded.
 */
export function showHfProblem(error: unknown, retry?: () => void): boolean {
  const problem = parseHfProblem(error);
  if (!problem) return false;
  void useHfAccountStore
    .getState()
    .load()
    .then(() => presentHfProblem(problem, retry));
  return true;
}
