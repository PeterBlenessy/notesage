// @vitest-environment jsdom
import "@/test/tauri-mock";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { emitMockEvent, getListenerCount, setMockInvokeHandler } from "@/test/tauri-mock";
import { DAY_CHECK_MS, DIGEST_SETTLE_MS, LIMIT_SETTLE_MS, useKnowledgeDigest } from "@/hooks/useKnowledgeDigest";
import type { Connection } from "@/lib/ai/connections";
import { useConnectionsStore } from "@/stores/connections-store";
import { useRoutingStore } from "@/stores/routing-store";
import { useFlagStore } from "@/stores/flag-store";
import { useInboxStore, type InboxItem } from "@/stores/inbox-store";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import { useKnowledgeDigestStore, WIDE_SCOPE_POLL_MS } from "@/stores/knowledge-digest-store";
import { useKnowledgeMeaningStore } from "@/stores/knowledge-meaning-store";
import type { MeaningStatus } from "@/lib/knowledge/types";

function meaningStatus(overrides: Partial<MeaningStatus> = {}): MeaningStatus {
  return {
    model: { id: "m", name: "M", sizeBytes: 100, licence: "L", source: "https://example.org" },
    installed: false, downloading: false, preparing: false, prepared: 0, total: 0,
    ...overrides,
  };
}

function item(name: string): InboxItem {
  return { path: `/lib/Inbox/${name}`, name, kind: "html", modified: 1 } as unknown as InboxItem;
}

const connection = {
  id: "c1", provider: "openai", authMethod: "api_key", label: "OpenAI",
  credentials: { type: "api_key" }, config: { model: "gpt-x" },
} as unknown as Connection;

function route(to: Connection | null, model?: string) {
  useRoutingStore.setState({
    getConnectionForUseCase: () => to,
    getModelForUseCase: () => model,
  } as unknown as Partial<ReturnType<typeof useRoutingStore.getState>>);
}

describe("useKnowledgeDigest", () => {
  const invoked: string[] = [];
  let run: ReturnType<typeof vi.fn<(options?: { manual?: boolean }) => Promise<void>>>;
  let reconsider: ReturnType<typeof vi.fn<(options?: { rerouted?: boolean }) => Promise<void>>>;

  beforeEach(() => {
    vi.useFakeTimers();
    invoked.length = 0;
    const record = (name: string, value: unknown) =>
      setMockInvokeHandler(name, () => {
        invoked.push(name);
        return value;
      });
    record("knowledge_sync", { sources: 0, topics: 0, claims: 0 });
    record("knowledge_overview", { sources: 0, topics: 0, claims: 0 });
    record("knowledge_topics", []);
    record("knowledge_for_sources", {});
    run = vi.fn(async () => {});
    // Also so that a test whose clock happens to pass midnight starts nothing.
    reconsider = vi.fn(async () => {});
    route(null);
    useKnowledgeDigestStore.setState({
      run,
      reconsider,
      dailyLimit: 30,
      retryAt: 0,
      status: "idle",
      includeTranscripts: false,
      includeLibrary: false,
    });
    useFlagStore.setState({ enabled: [] });
    useInboxStore.setState({ dir: "/lib/Inbox", items: [item("a.html")] });
    useKnowledgeStore.setState({ briefs: {}, ready: false });
    useKnowledgeMeaningStore.setState({ status: null, download: null, error: null, removing: false });
    record("knowledge_meaning_status", meaningStatus());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("is completely inert while the flag is off", async () => {
    renderHook(() => useKnowledgeDigest());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DIGEST_SETTLE_MS * 3);
    });
    expect(invoked).toEqual([]);
    expect(run).not.toHaveBeenCalled();
    expect(getListenerCount("knowledge-changed")).toBe(0);
  });

  it("syncs at launch, then reads the Inbox once it has settled", async () => {
    useFlagStore.setState({ enabled: ["knowledge"] });
    renderHook(() => useKnowledgeDigest());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(invoked).toContain("knowledge_sync");
    expect(invoked).toContain("knowledge_for_sources");
    expect(run).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(DIGEST_SETTLE_MS);
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith();
  });

  it("waits for the backend to know the library before reading anything", async () => {
    let known = false;
    setMockInvokeHandler("knowledge_sync", () => {
      invoked.push("knowledge_sync");
      if (!known) throw new Error("knowledge:not-ready");
      return { sources: 0, topics: 0, claims: 0 };
    });
    useFlagStore.setState({ enabled: ["knowledge"] });
    renderHook(() => useKnowledgeDigest());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(DIGEST_SETTLE_MS * 2);
    });
    // Asked more than once, and did nothing else meanwhile.
    expect(invoked.filter((name) => name === "knowledge_sync").length).toBeGreaterThan(1);
    expect(invoked.filter((name) => name !== "knowledge_sync")).toEqual([]);
    expect(run).not.toHaveBeenCalled();
    expect(useKnowledgeStore.getState().error).toBeNull();

    known = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(invoked).toContain("knowledge_for_sources");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DIGEST_SETTLE_MS);
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("treats a burst of arrivals as one pass", async () => {
    useFlagStore.setState({ enabled: ["knowledge"] });
    renderHook(() => useKnowledgeDigest());
    for (const name of ["b.html", "c.html", "d.html"]) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(DIGEST_SETTLE_MS / 2);
        useInboxStore.setState({ items: [...useInboxStore.getState().items, item(name)] });
      });
    }
    expect(run).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DIGEST_SETTLE_MS);
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("repaints what is on screen when a digest is saved", async () => {
    useFlagStore.setState({ enabled: ["knowledge"] });
    renderHook(() => useKnowledgeDigest());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    invoked.length = 0;

    await act(async () => {
      emitMockEvent("knowledge-changed", { sourceId: "h1" });
      emitMockEvent("knowledge-changed", { sourceId: "h2" });
      await vi.advanceTimersByTimeAsync(500);
    });
    // Two saves, one repaint.
    expect(invoked.filter((name) => name === "knowledge_overview")).toHaveLength(1);
    expect(invoked.filter((name) => name === "knowledge_for_sources")).toHaveLength(1);
  });

  it("tries again by itself after the connection stopped answering", async () => {
    useFlagStore.setState({ enabled: ["knowledge"] });
    renderHook(() => useKnowledgeDigest());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DIGEST_SETTLE_MS + 10);
    });
    expect(run).toHaveBeenCalledTimes(1);

    await act(async () => {
      useKnowledgeDigestStore.setState({ status: "failing", retryAt: Date.now() + 60_000 });
      await vi.advanceTimersByTimeAsync(59_000);
    });
    expect(run).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("takes the screen and the Inbox summaries away when the flag is turned off", async () => {
    useFlagStore.setState({ enabled: ["knowledge"] });
    renderHook(() => useKnowledgeDigest());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    useKnowledgeStore.setState({
      open: true,
      briefs: { "/lib/Inbox/a.html": { summary: "S", topics: ["T"], claimCount: 1 } },
    });

    invoked.length = 0;
    await act(async () => {
      useFlagStore.setState({ enabled: [] });
    });
    expect(useKnowledgeStore.getState().open).toBe(false);
    expect(useKnowledgeStore.getState().briefs).toEqual({});
    expect(invoked).toEqual([]);
  });

  it("stops listening and cancels a pending pass when the flag is turned off", async () => {
    useFlagStore.setState({ enabled: ["knowledge"] });
    renderHook(() => useKnowledgeDigest());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(getListenerCount("knowledge-changed")).toBe(1);

    await act(async () => {
      useFlagStore.setState({ enabled: [] });
      await vi.advanceTimersByTimeAsync(DIGEST_SETTLE_MS * 2);
    });
    expect(run).not.toHaveBeenCalled();
    expect(getListenerCount("knowledge-changed")).toBe(0);
  });

  it("does not look again on a quiet Inbox while only the Inbox is read", async () => {
    useFlagStore.setState({ enabled: ["knowledge"] });
    renderHook(() => useKnowledgeDigest());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DIGEST_SETTLE_MS + 10);
    });
    expect(run).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(WIDE_SCOPE_POLL_MS * 3);
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["recordings", { includeTranscripts: true }],
    ["the whole library", { includeLibrary: true }],
  ])("keeps looking every so often while %s are read too", async (_what, scope) => {
    useFlagStore.setState({ enabled: ["knowledge"] });
    renderHook(() => useKnowledgeDigest());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DIGEST_SETTLE_MS + 10);
    });
    expect(run).toHaveBeenCalledTimes(1);

    // Switching it on looks once soon after, without waiting a whole period.
    await act(async () => {
      useKnowledgeDigestStore.setState(scope);
      await vi.advanceTimersByTimeAsync(DIGEST_SETTLE_MS + 10);
    });
    expect(run).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(WIDE_SCOPE_POLL_MS);
    });
    expect(run).toHaveBeenCalledTimes(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WIDE_SCOPE_POLL_MS);
    });
    expect(run).toHaveBeenCalledTimes(4);

    // Switched back to the Inbox alone: the clock stops.
    await act(async () => {
      useKnowledgeDigestStore.setState({ includeTranscripts: false, includeLibrary: false });
      await vi.advanceTimersByTimeAsync(WIDE_SCOPE_POLL_MS * 2);
    });
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("stops the periodic look when the flag is turned off", async () => {
    useFlagStore.setState({ enabled: ["knowledge"] });
    useKnowledgeDigestStore.setState({ includeLibrary: true });
    renderHook(() => useKnowledgeDigest());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DIGEST_SETTLE_MS + 10);
    });
    const before = run.mock.calls.length;
    expect(before).toBeGreaterThan(0);

    await act(async () => {
      useFlagStore.setState({ enabled: [] });
      await vi.advanceTimersByTimeAsync(WIDE_SCOPE_POLL_MS * 2);
    });
    expect(run).toHaveBeenCalledTimes(before);
  });

  it("leaves search by meaning alone without its model, and hears nothing while the flag is off", async () => {
    renderHook(() => useKnowledgeDigest());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(getListenerCount("knowledge-meaning-progress")).toBe(0);
    expect(invoked).toEqual([]);

    await act(async () => {
      useFlagStore.setState({ enabled: ["knowledge"] });
      await vi.advanceTimersByTimeAsync(50);
    });
    // Asked where things stand, once the backend knows the library; nothing
    // is prepared, because there is no model to prepare with.
    expect(invoked).toContain("knowledge_meaning_status");
    expect(invoked).not.toContain("knowledge_meaning_prepare");
    expect(useKnowledgeMeaningStore.getState().status?.installed).toBe(false);
  });

  it("does not start search by meaning when Knowledge is switched off before it was listening", async () => {
    useFlagStore.setState({ enabled: ["knowledge"] });
    useKnowledgeStore.setState({ ready: true });
    renderHook(() => useKnowledgeDigest());
    // Off again at once: the listeners are still being set up.
    act(() => useFlagStore.setState({ enabled: [] }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(invoked).not.toContain("knowledge_meaning_status");
    expect(getListenerCount("knowledge-meaning-progress")).toBe(0);
    expect(getListenerCount("knowledge-meaning-download-progress")).toBe(0);
  });

  it("lets search by meaning catch up at launch, and hears how it is going", async () => {
    setMockInvokeHandler("knowledge_meaning_status", () => {
      invoked.push("knowledge_meaning_status");
      return meaningStatus({ installed: true, prepared: 3, total: 40 });
    });
    setMockInvokeHandler("knowledge_meaning_prepare", () => {
      invoked.push("knowledge_meaning_prepare");
      return true;
    });
    useFlagStore.setState({ enabled: ["knowledge"] });
    renderHook(() => useKnowledgeDigest());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(invoked.filter((name) => name === "knowledge_meaning_prepare")).toHaveLength(1);
    // Not before the backend knew the library.
    expect(invoked.indexOf("knowledge_sync")).toBeLessThan(invoked.indexOf("knowledge_meaning_status"));

    act(() => emitMockEvent("knowledge-meaning-progress", { preparing: true, prepared: 19, total: 40 }));
    expect(useKnowledgeMeaningStore.getState().status).toMatchObject({ preparing: true, prepared: 19, total: 40 });

    useKnowledgeMeaningStore.setState({ download: { downloaded: 0, total: 100 } });
    act(() => emitMockEvent("knowledge-meaning-download-progress", { downloaded: 60, total: 100 }));
    expect(useKnowledgeMeaningStore.getState().download).toEqual({ downloaded: 60, total: 100 });

    await act(async () => {
      useFlagStore.setState({ enabled: [] });
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(getListenerCount("knowledge-meaning-progress")).toBe(0);
    expect(getListenerCount("knowledge-meaning-download-progress")).toBe(0);
  });

  describe("when what stood in the way of reading may be gone", () => {
    /** The hook mounted, the library known, and the first pass behind it. */
    async function mounted() {
      useFlagStore.setState({ enabled: ["knowledge"] });
      const hook = renderHook(() => useKnowledgeDigest());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(DIGEST_SETTLE_MS + 10);
      });
      expect(useKnowledgeStore.getState().ready).toBe(true);
      expect(reconsider).not.toHaveBeenCalled();
      return hook;
    }

    it("looks again when a connection is added or Agent Tasks is routed elsewhere", async () => {
      await mounted();
      act(() => route(connection));
      expect(reconsider).toHaveBeenCalledTimes(1);
      expect(reconsider).toHaveBeenLastCalledWith({ rerouted: true });

      // Another model on the same connection is another route.
      act(() => route(connection, "gpt-small"));
      expect(reconsider).toHaveBeenCalledTimes(2);

      // And so is having none.
      act(() => route(null));
      expect(reconsider).toHaveBeenCalledTimes(3);
    });

    it("hears of a connection that appears in the list, not only of the routing", async () => {
      // The routing names a connection that is not there yet.
      useRoutingStore.setState({
        getConnectionForUseCase: () => useConnectionsStore.getState().connections[0] ?? null,
        getModelForUseCase: () => undefined,
      } as unknown as Partial<ReturnType<typeof useRoutingStore.getState>>);
      const before = useConnectionsStore.getState().connections;
      useConnectionsStore.setState({ connections: [] });
      try {
        await mounted();
        act(() => useConnectionsStore.setState({ connections: [connection] }));
        expect(reconsider).toHaveBeenCalledTimes(1);
        expect(reconsider).toHaveBeenLastCalledWith({ rerouted: true });
      } finally {
        useConnectionsStore.setState({ connections: before });
      }
    });

    it("does not look again for a change that leaves the route as it was", async () => {
      route(connection);
      await mounted();
      act(() => route(connection));
      act(() => useConnectionsStore.setState({}));
      expect(reconsider).not.toHaveBeenCalled();
    });

    it("looks again once the daily limit has been raised, however many digits it took", async () => {
      await mounted();
      await act(async () => {
        // "300", typed over "30".
        useKnowledgeDigestStore.setState({ dailyLimit: 31 });
        await vi.advanceTimersByTimeAsync(LIMIT_SETTLE_MS / 2);
        useKnowledgeDigestStore.setState({ dailyLimit: 300 });
        await vi.advanceTimersByTimeAsync(LIMIT_SETTLE_MS / 2);
      });
      expect(reconsider).not.toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(LIMIT_SETTLE_MS);
      });
      expect(reconsider).toHaveBeenCalledTimes(1);
      expect(reconsider).toHaveBeenLastCalledWith({ rerouted: false });
    });

    it("does not look again when the limit is lowered", async () => {
      await mounted();
      await act(async () => {
        useKnowledgeDigestStore.setState({ dailyLimit: 5 });
        await vi.advanceTimersByTimeAsync(LIMIT_SETTLE_MS * 3);
      });
      expect(reconsider).not.toHaveBeenCalled();
    });

    it("looks again when a new day begins", async () => {
      vi.setSystemTime(new Date(2026, 4, 17, 23, 58, 0));
      await mounted();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(DAY_CHECK_MS);
      });
      // Still the 17th.
      expect(reconsider).not.toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(DAY_CHECK_MS * 2);
      });
      expect(reconsider).toHaveBeenCalledTimes(1);
      expect(reconsider).toHaveBeenLastCalledWith({ rerouted: false });
      // Once a day, not once a minute.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(DAY_CHECK_MS * 5);
      });
      expect(reconsider).toHaveBeenCalledTimes(1);
    });

    it("stops watching when the flag is turned off, or the hook goes away", async () => {
      vi.setSystemTime(new Date(2026, 4, 17, 12, 0, 0));
      const hook = await mounted();
      await act(async () => {
        useKnowledgeDigestStore.setState({ dailyLimit: 40 });
        useFlagStore.setState({ enabled: [] });
      });
      await act(async () => {
        route(connection);
        vi.setSystemTime(new Date(2026, 4, 18, 12, 0, 0));
        await vi.advanceTimersByTimeAsync(DAY_CHECK_MS * 2 + LIMIT_SETTLE_MS);
      });
      expect(reconsider).not.toHaveBeenCalled();

      await act(async () => {
        useFlagStore.setState({ enabled: ["knowledge"] });
        await vi.advanceTimersByTimeAsync(DIGEST_SETTLE_MS);
      });
      hook.unmount();
      await act(async () => {
        route(null);
        useKnowledgeDigestStore.setState({ dailyLimit: 50 });
        vi.setSystemTime(new Date(2026, 4, 19, 12, 0, 0));
        await vi.advanceTimersByTimeAsync(DAY_CHECK_MS * 2 + LIMIT_SETTLE_MS);
      });
      expect(reconsider).not.toHaveBeenCalled();
    });

    it("watches nothing while the flag is off", async () => {
      renderHook(() => useKnowledgeDigest());
      await act(async () => {
        route(connection);
        useKnowledgeDigestStore.setState({ dailyLimit: 40 });
        await vi.advanceTimersByTimeAsync(LIMIT_SETTLE_MS * 2);
      });
      expect(reconsider).not.toHaveBeenCalled();
    });
  });
});
