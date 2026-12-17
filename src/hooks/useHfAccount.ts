import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { log } from "@/lib/logger";
import type { HfAccountStatus } from "@/lib/huggingface";
import { useHfAccountStore } from "@/stores/hf-account-store";

/**
 * useHfAccount — keeps the Hugging Face account on screen true while a
 * component that shows it is mounted.
 *
 * Reads the status every time it mounts, then follows `hf-account-changed`:
 * the backend emits it when a sign-in completes, on sign-out, and when a
 * download or a search finds that Hugging Face no longer accepts the stored
 * sign-in. Every mount, because nothing listens while the component is off
 * screen, and a change in that time would otherwise never be shown.
 */
export function useHfAccount(): void {
  useEffect(() => {
    void useHfAccountStore.getState().load();

    const unlisten = listen<HfAccountStatus>("hf-account-changed", (event) => {
      useHfAccountStore.getState().apply(event.payload);
    });
    return () => {
      unlisten
        .then((stop) => stop())
        .catch((error: unknown) => log.warn("huggingface", "Could not stop listening for account changes", error));
    };
  }, []);
}
