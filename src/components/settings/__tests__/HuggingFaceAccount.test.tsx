// @vitest-environment jsdom
import "@/test/tauri-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, renderWithProviders, screen, waitFor } from "@/test/component-harness";
import { emitMockEvent, getListenerCount, setMockInvokeHandler } from "@/test/tauri-mock";
import { HuggingFaceAccount } from "@/components/settings/HuggingFaceAccount";
import { SIGNED_OUT, type HfAccountStatus } from "@/lib/huggingface";
import { useHfAccountStore } from "@/stores/hf-account-store";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => undefined) }));

const READY: HfAccountStatus = { ...SIGNED_OUT, configured: true };
const SIGNED_IN: HfAccountStatus = { ...READY, signedIn: true, username: "ada", name: "Ada L" };

function line(): string {
  return screen.getByTestId("hf-account-line").textContent ?? "";
}

describe("HuggingFaceAccount", () => {
  beforeEach(() => {
    useHfAccountStore.setState({ status: SIGNED_OUT, loaded: false, signingIn: false });
    setMockInvokeHandler("hf_account_status", () => READY);
  });

  it("shows nothing until the account has been read", async () => {
    renderWithProviders(<HuggingFaceAccount />);
    expect(screen.queryByTestId("hf-account")).toBeNull();
    await waitFor(() => expect(screen.getByTestId("hf-account")).toBeTruthy());
  });

  it("reads the account again each time it comes on screen", async () => {
    // Nothing listens while the card is off screen, so a sign-in the backend
    // found rejected in that time is only learnt by asking.
    setMockInvokeHandler("hf_account_status", () => SIGNED_IN);
    const first = renderWithProviders(<HuggingFaceAccount />);
    await waitFor(() => expect(line()).toMatch(/Signed in as Ada L/));
    first.unmount();

    setMockInvokeHandler("hf_account_status", () => ({ ...READY, username: "ada", needsSignIn: true }));
    renderWithProviders(<HuggingFaceAccount />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Sign in again" })).toBeTruthy());
  });

  it("offers to sign in when signed out, and says it is optional", async () => {
    renderWithProviders(<HuggingFaceAccount />);
    await waitFor(() => expect(line()).toMatch(/Public models download without it/));
    expect(screen.getByRole("button", { name: "Sign in with Hugging Face" })).toBeTruthy();
  });

  it("shows nothing at all in a build that cannot sign in", async () => {
    // No OAuth client ID: a card that only says "not available" is noise.
    setMockInvokeHandler("hf_account_status", () => SIGNED_OUT);
    renderWithProviders(<HuggingFaceAccount />);
    await waitFor(() => expect(useHfAccountStore.getState().loaded).toBe(true));
    expect(screen.queryByTestId("hf-account")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("waits for the browser, can be cancelled, and shows who signed in", async () => {
    let finish: (status: HfAccountStatus) => void = () => {};
    setMockInvokeHandler("hf_sign_in", () => new Promise<HfAccountStatus>((resolve) => (finish = resolve)));
    const cancel = vi.fn(() => undefined);
    setMockInvokeHandler("hf_sign_in_cancel", cancel);

    renderWithProviders(<HuggingFaceAccount />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign in with Hugging Face" }));
    await waitFor(() => expect(line()).toMatch(/Waiting for you to approve in the browser/));

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));

    await act(async () => finish(SIGNED_IN));
    await waitFor(() => expect(line()).toBe("Signed in as Ada L (ada). Downloads and searches use this account."));
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
  });

  it("signs out", async () => {
    setMockInvokeHandler("hf_account_status", () => SIGNED_IN);
    setMockInvokeHandler("hf_sign_out", () => READY);
    renderWithProviders(<HuggingFaceAccount />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    await screen.findByRole("button", { name: "Sign in with Hugging Face" });
  });

  it("asks to sign in again when Hugging Face stopped accepting the sign-in", async () => {
    setMockInvokeHandler("hf_account_status", () => ({ ...READY, username: "ada", needsSignIn: true }));
    renderWithProviders(<HuggingFaceAccount />);
    await waitFor(() => expect(line()).toMatch(/no longer accepts the sign-in for ada/));
    expect(screen.getByRole("button", { name: "Sign in again" })).toBeTruthy();
  });

  it("follows a change the backend reports, and stops listening when it goes away", async () => {
    setMockInvokeHandler("hf_account_status", () => SIGNED_IN);
    const view = renderWithProviders(<HuggingFaceAccount />);
    await screen.findByRole("button", { name: "Sign out" });
    await waitFor(() => expect(getListenerCount("hf-account-changed")).toBe(1));

    // A download found the token rejected.
    act(() => emitMockEvent("hf-account-changed", { ...READY, username: "ada", needsSignIn: true }));
    await screen.findByRole("button", { name: "Sign in again" });

    view.unmount();
    await waitFor(() => expect(getListenerCount("hf-account-changed")).toBe(0));
  });
});
