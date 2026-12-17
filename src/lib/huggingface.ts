import { t } from "@/lib/i18n";

/**
 * The user's own Hugging Face account, as the app sees it.
 *
 * Models are downloaded from Hugging Face. Signed in, every request goes out
 * as the user — higher limits, and the gated models they have been given
 * access to. Signed out (or with a sign-in Hugging Face no longer accepts)
 * the same requests go out anonymously, which is enough for public models.
 *
 * The token never reaches this side: the backend holds it in the Keychain and
 * reports only who is signed in.
 */
export interface HfAccountStatus {
  /** Sign-in can be offered at all (the build knows its OAuth client ID). */
  configured: boolean;
  signedIn: boolean;
  username: string | null;
  name: string | null;
  /** Was signed in, but Hugging Face rejected the sign-in since. */
  needsSignIn: boolean;
}

export const SIGNED_OUT: HfAccountStatus = {
  configured: false,
  signedIn: false,
  username: null,
  name: null,
  needsSignIn: false,
};

/** Bare error strings from the backend. */
export const HF_ERRORS = {
  notConfigured: "hf:not-configured",
  signInInProgress: "hf:sign-in-in-progress",
  cancelled: "hf:cancelled",
  timeout: "hf:timeout",
  denied: "hf:denied",
} as const;

/** What stood between the user and a Hugging Face file. */
export type HfProblem =
  /** The file needs an account and there is none Hugging Face accepts. */
  | { kind: "sign-in-required" }
  /** Signed in, but this account has not been given access to the repo. */
  | { kind: "access-required"; url: string | null }
  /** Too many requests; `seconds` until the limit resets, 0 when unknown. */
  | { kind: "rate-limited"; seconds: number };

const PROBLEM = /hf:(sign-in-required|access-required|rate-limited)(?: (\S+))?/;

function text(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Only a real Hugging Face page is worth offering to open. */
function repoPage(candidate: string | undefined): string | null {
  if (!candidate) return null;
  try {
    const url = new URL(candidate);
    return url.protocol === "https:" && url.hostname === "huggingface.co" ? url.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Read a Hugging Face problem out of a failed download, search or lookup.
 * `null` for every other failure. Searched for anywhere in the message, since
 * some callers wrap the backend's string in their own sentence.
 */
export function parseHfProblem(error: unknown): HfProblem | null {
  const match = PROBLEM.exec(text(error));
  if (!match) return null;
  const [, kind, detail] = match;
  if (kind === "sign-in-required") return { kind };
  if (kind === "access-required") return { kind, url: repoPage(detail) };
  const seconds = Number(detail);
  return { kind: "rate-limited", seconds: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0 };
}

/**
 * One sentence for the person, in their language. `account` is who is asking:
 * a sentence must not tell somebody to sign in when they are signed in, or
 * when this build has no way to.
 */
export function hfProblemMessage(
  problem: HfProblem,
  account: Pick<HfAccountStatus, "configured" | "signedIn">,
): string {
  const { configured, signedIn } = account;
  if (problem.kind === "sign-in-required") {
    return configured ? t("hf.problem.signInRequired") : t("hf.problem.signInUnavailable");
  }
  if (problem.kind === "access-required") return t("hf.problem.accessRequired");
  const minutes = Math.ceil(problem.seconds / 60);
  const wait =
    problem.seconds === 0
      ? t("hf.problem.rateLimited")
      : t("hf.problem.rateLimitedFor", { minutes: Math.max(1, minutes) });
  return signedIn || !configured ? wait : `${wait} ${t("hf.problem.rateLimitedSignIn")}`;
}

/** Why a sign-in did not complete, or `null` when the user simply cancelled. */
export function signInFailureMessage(error: unknown): string | null {
  const message = text(error);
  if (message.includes(HF_ERRORS.cancelled)) return null;
  if (message.includes(HF_ERRORS.denied)) return t("hf.signIn.denied");
  if (message.includes(HF_ERRORS.timeout)) return t("hf.signIn.timeout");
  if (message.includes(HF_ERRORS.notConfigured)) return t("hf.notConfigured");
  if (message.includes(HF_ERRORS.signInInProgress)) return t("hf.signIn.inProgress");
  return t("hf.signIn.failed", { error: message });
}
