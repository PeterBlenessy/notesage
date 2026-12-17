// @vitest-environment jsdom
import "@/test/tauri-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import { SIGNED_OUT } from "@/lib/huggingface";
import { useHfAccountStore } from "@/stores/hf-account-store";
import { useLocalAIStore } from "@/stores/local-ai-store";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => undefined) }));

interface ToastOptions {
  action?: { label: string; onClick: () => void };
}

async function downloadEnds(modelId: string): Promise<void> {
  await vi.waitFor(() => expect(useLocalAIStore.getState().downloads[modelId]).toBeUndefined());
}

describe("local-ai-store — a download Hugging Face refused", () => {
  beforeEach(() => {
    vi.mocked(toast.error).mockClear();
    vi.mocked(toast.success).mockClear();
    useLocalAIStore.setState({ downloads: {} });
    useHfAccountStore.setState({ status: { ...SIGNED_OUT, configured: true }, loaded: true, signingIn: false });
    setMockInvokeHandler("list_local_models", () => []);
    setMockInvokeHandler("hf_account_status", () => ({ ...SIGNED_OUT, configured: true }));
  });

  it("offers to sign in, then downloads again as the account", async () => {
    let attempts = 0;
    setMockInvokeHandler("download_local_model", () => {
      attempts += 1;
      if (attempts === 1) throw new Error("hf:sign-in-required");
      return undefined;
    });
    setMockInvokeHandler("hf_sign_in", () => ({
      configured: true,
      signedIn: true,
      username: "ada",
      name: null,
      needsSignIn: false,
    }));

    useLocalAIStore.getState().downloadModel("gated-model");
    await downloadEnds("gated-model");

    const calls = vi.mocked(toast.error).mock.calls;
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(String(calls[0][0])).toBe("This model needs a Hugging Face account. Sign in, then try again.");

    (calls[0][1] as ToastOptions).action?.onClick();
    await vi.waitFor(() => expect(attempts).toBe(2));
    await downloadEnds("gated-model");
    expect(toast.success).toHaveBeenCalledWith("Model downloaded");
  });

  it("keeps its own message for any other failure, and none for a cancel", async () => {
    setMockInvokeHandler("download_local_model", () => {
      throw new Error("Download stalled: no data received for 30 seconds");
    });
    useLocalAIStore.getState().downloadModel("m");
    await downloadEnds("m");
    expect(String(vi.mocked(toast.error).mock.calls[0][0])).toContain("Download failed:");

    vi.mocked(toast.error).mockClear();
    setMockInvokeHandler("download_local_model", () => {
      throw new Error("Download cancelled");
    });
    useLocalAIStore.getState().downloadModel("m");
    await downloadEnds("m");
    expect(toast.error).not.toHaveBeenCalled();
  });
});
