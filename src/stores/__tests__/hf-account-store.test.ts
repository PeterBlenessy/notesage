// @vitest-environment jsdom
import "@/test/tauri-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { openUrl } from "@tauri-apps/plugin-opener";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import { SIGNED_OUT, type HfAccountStatus } from "@/lib/huggingface";
import { showHfProblem, useHfAccountStore } from "@/stores/hf-account-store";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => undefined) }));

const READY: HfAccountStatus = { ...SIGNED_OUT, configured: true };
const SIGNED_IN: HfAccountStatus = { ...READY, signedIn: true, username: "ada", name: "Ada L" };

interface ToastOptions {
  action?: { label: string; onClick: () => void };
}

/** The options of the only error toast shown. */
function onlyErrorToast(): { message: string; options: ToastOptions | undefined } {
  const calls = vi.mocked(toast.error).mock.calls;
  expect(calls).toHaveLength(1);
  return { message: String(calls[0][0]), options: calls[0][1] as ToastOptions | undefined };
}

describe("hf-account-store", () => {
  beforeEach(() => {
    vi.mocked(toast.error).mockClear();
    vi.mocked(toast.success).mockClear();
    vi.mocked(openUrl).mockClear();
    useHfAccountStore.setState({ status: SIGNED_OUT, loaded: false, signingIn: false });
  });

  it("loads who is signed in", async () => {
    setMockInvokeHandler("hf_account_status", () => SIGNED_IN);
    await useHfAccountStore.getState().load();
    expect(useHfAccountStore.getState()).toMatchObject({ status: SIGNED_IN, loaded: true });
  });

  it("stays signed out, and loaded, when the status cannot be read", async () => {
    setMockInvokeHandler("hf_account_status", () => {
      throw new Error("keychain unavailable");
    });
    await useHfAccountStore.getState().load();
    expect(useHfAccountStore.getState()).toMatchObject({ status: SIGNED_OUT, loaded: true });
  });

  it("signs in, shows who, and is waiting only while the browser is open", async () => {
    let finish: (status: HfAccountStatus) => void = () => {};
    setMockInvokeHandler("hf_sign_in", () => new Promise<HfAccountStatus>((resolve) => (finish = resolve)));

    const pending = useHfAccountStore.getState().signIn();
    expect(useHfAccountStore.getState().signingIn).toBe(true);
    // A second click while waiting does not open a second browser page.
    expect(await useHfAccountStore.getState().signIn()).toBe(false);

    finish(SIGNED_IN);
    expect(await pending).toBe(true);
    expect(useHfAccountStore.getState()).toMatchObject({ status: SIGNED_IN, signingIn: false });
    expect(toast.success).toHaveBeenCalledWith("Signed in to Hugging Face as ada");
  });

  it("says nothing when the user cancelled, and explains any other failure", async () => {
    setMockInvokeHandler("hf_sign_in", () => {
      throw new Error("hf:cancelled");
    });
    expect(await useHfAccountStore.getState().signIn()).toBe(false);
    expect(toast.error).not.toHaveBeenCalled();
    expect(useHfAccountStore.getState().signingIn).toBe(false);

    setMockInvokeHandler("hf_sign_in", () => {
      throw new Error("hf:denied");
    });
    expect(await useHfAccountStore.getState().signIn()).toBe(false);
    expect(onlyErrorToast().message).toMatch(/declined/);
  });

  it("asks the backend to give up a pending sign-in", async () => {
    const cancel = vi.fn(() => undefined);
    setMockInvokeHandler("hf_sign_in_cancel", cancel);
    useHfAccountStore.getState().cancelSignIn();
    await Promise.resolve();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("signs out", async () => {
    useHfAccountStore.setState({ status: SIGNED_IN, loaded: true });
    setMockInvokeHandler("hf_sign_out", () => READY);
    await useHfAccountStore.getState().signOut();
    expect(useHfAccountStore.getState().status).toEqual(READY);
  });

  it("keeps the account on screen when signing out fails", async () => {
    useHfAccountStore.setState({ status: SIGNED_IN, loaded: true });
    setMockInvokeHandler("hf_sign_out", () => {
      throw new Error("keychain unavailable");
    });
    await useHfAccountStore.getState().signOut();
    expect(useHfAccountStore.getState().status).toEqual(SIGNED_IN);
    expect(onlyErrorToast().message).toMatch(/Could not sign out/);
  });
});

/** The toast `showHfProblem` puts up once it has read the account. */
async function shownProblem(): Promise<{ message: string; options: ToastOptions | undefined }> {
  await vi.waitFor(() => expect(toast.error).toHaveBeenCalled());
  return onlyErrorToast();
}

/** What the backend says the account is, when asked. */
function backendAccount(status: HfAccountStatus): void {
  setMockInvokeHandler("hf_account_status", () => status);
}

describe("showHfProblem", () => {
  beforeEach(() => {
    vi.mocked(toast.error).mockClear();
    vi.mocked(toast.success).mockClear();
    vi.mocked(openUrl).mockClear();
    useHfAccountStore.setState({ status: READY, loaded: true, signingIn: false });
    backendAccount(READY);
  });

  it("leaves every other failure to the caller", async () => {
    expect(showHfProblem(new Error("Download failed with status: 500"))).toBe(false);
    await Promise.resolve();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("offers to sign in, and tries the download again once signed in", async () => {
    setMockInvokeHandler("hf_sign_in", () => SIGNED_IN);
    const retry = vi.fn();
    expect(showHfProblem("hf:sign-in-required", retry)).toBe(true);

    const { message, options } = await shownProblem();
    expect(message).toMatch(/needs a Hugging Face account/);
    expect(options?.action?.label).toBe("Sign in with Hugging Face");

    options?.action?.onClick();
    await vi.waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
  });

  it("does not try again when the sign-in did not happen", async () => {
    setMockInvokeHandler("hf_sign_in", () => {
      throw new Error("hf:cancelled");
    });
    const retry = vi.fn();
    showHfProblem("hf:sign-in-required", retry);
    (await shownProblem()).options?.action?.onClick();
    await vi.waitFor(() => expect(useHfAccountStore.getState().signingIn).toBe(false));
    expect(retry).not.toHaveBeenCalled();
  });

  it("reads the account first, when nothing has shown it yet this session", async () => {
    // A speech model downloaded before the Local AI settings were opened:
    // the store still holds its signed-out, not-configured default.
    useHfAccountStore.setState({ status: SIGNED_OUT, loaded: false });
    expect(showHfProblem("hf:sign-in-required")).toBe(true);
    expect((await shownProblem()).options?.action?.label).toBe("Sign in with Hugging Face");
    expect(useHfAccountStore.getState()).toMatchObject({ status: READY, loaded: true });
  });

  it("reads the account again, since the refused request may have changed it", async () => {
    // The store says signed in; the backend found the sign-in rejected on
    // the request that failed, while nothing was listening for the event.
    useHfAccountStore.setState({ status: SIGNED_IN, loaded: true });
    backendAccount({ ...READY, username: "ada", needsSignIn: true });
    showHfProblem("hf:rate-limited 60");
    expect((await shownProblem()).message).toMatch(/Signing in raises the limit/);
    expect(useHfAccountStore.getState().status.needsSignIn).toBe(true);
  });

  it("still shows the problem when the account cannot be read", async () => {
    setMockInvokeHandler("hf_account_status", () => {
      throw new Error("keychain unavailable");
    });
    expect(showHfProblem("hf:sign-in-required")).toBe(true);
    expect((await shownProblem()).message).toMatch(/needs a Hugging Face account/);
  });

  it("offers no sign-in in a build that cannot sign in", async () => {
    backendAccount(SIGNED_OUT);
    expect(showHfProblem("hf:sign-in-required")).toBe(true);
    const { message, options } = await shownProblem();
    expect(options).toBeUndefined();
    // And does not tell them to do what they cannot.
    expect(message).toMatch(/cannot sign in/);
    expect(message).not.toMatch(/Sign in, then try again/);
  });

  it("opens the model page when the account lacks access to it", async () => {
    backendAccount(SIGNED_IN);
    expect(showHfProblem("hf:access-required https://huggingface.co/google/gemma-4-it")).toBe(true);
    const { message, options } = await shownProblem();
    expect(message).toMatch(/has not been given access/);
    expect(options?.action?.label).toBe("Open model page");
    options?.action?.onClick();
    expect(openUrl).toHaveBeenCalledWith("https://huggingface.co/google/gemma-4-it");
  });

  it("opens nothing for a page that is not on Hugging Face", async () => {
    backendAccount(SIGNED_IN);
    expect(showHfProblem("hf:access-required https://evil.example/x")).toBe(true);
    expect((await shownProblem()).options).toBeUndefined();
  });

  it("says how long to wait when requests are limited", async () => {
    expect(showHfProblem("hf:rate-limited 180")).toBe(true);
    const { message, options } = await shownProblem();
    expect(message).toMatch(/in 3 min/);
    expect(message).toMatch(/Signing in raises the limit/);
    expect(options).toBeUndefined();
  });

  it("does not suggest signing in to somebody who is signed in", async () => {
    backendAccount(SIGNED_IN);
    showHfProblem("hf:rate-limited 180");
    const { message } = await shownProblem();
    expect(message).toMatch(/in 3 min/);
    expect(message).not.toMatch(/Signing in raises the limit/);
  });
});
