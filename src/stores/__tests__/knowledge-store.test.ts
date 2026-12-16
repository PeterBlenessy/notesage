// @vitest-environment jsdom
import "@/test/tauri-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import { useInboxStore } from "@/stores/inbox-store";
import { useRecordingsStore } from "@/stores/recordings-store";
import type { TopicPage, TopicSummary } from "@/lib/knowledge/types";

const TOPICS: TopicSummary[] = [
  { name: "Solar power", kind: "concept", claimCount: 4, sourceCount: 2, lastSeen: "2026-12-01T10:00:00Z" },
  { name: "Ada Lovelace", kind: "person", claimCount: 1, sourceCount: 1, lastSeen: "2026-11-30T08:00:00Z" },
];

function page(name: string): TopicPage {
  return { name, kind: "concept", claims: [], sources: [], related: [] };
}

describe("knowledge-store", () => {
  beforeEach(() => {
    useKnowledgeStore.setState({
      open: false, topic: null, filter: "", topics: [], page: null, error: null, loading: false, briefs: {}, ready: false,
      overview: { sources: 0, topics: 0, claims: 0 },
    });
    useInboxStore.setState({ open: false });
    useRecordingsStore.setState({ open: false });
    setMockInvokeHandler("knowledge_overview", () => ({ sources: 2, topics: 2, claims: 5 }));
    setMockInvokeHandler("knowledge_topics", () => TOPICS);
    setMockInvokeHandler("knowledge_topic", (args) => page(String(args?.name)));
    setMockInvokeHandler("knowledge_sync", () => ({ sources: 2, topics: 2, claims: 5 }));
  });

  it("takes the document column from the Inbox and Recordings, and loads", async () => {
    useInboxStore.setState({ open: true });
    useRecordingsStore.setState({ open: true });

    useKnowledgeStore.getState().openKnowledge();

    expect(useKnowledgeStore.getState().open).toBe(true);
    expect(useInboxStore.getState().open).toBe(false);
    expect(useRecordingsStore.getState().open).toBe(false);
    await vi.waitFor(() => expect(useKnowledgeStore.getState().topics).toHaveLength(2));
    expect(useKnowledgeStore.getState().overview.claims).toBe(5);
  });

  it("gives the column back when the Inbox or Recordings opens", () => {
    useKnowledgeStore.setState({ open: true });
    useInboxStore.setState({ open: true });
    expect(useKnowledgeStore.getState().open).toBe(false);

    useKnowledgeStore.setState({ open: true });
    useRecordingsStore.setState({ open: true });
    expect(useKnowledgeStore.getState().open).toBe(false);
  });

  it("remembers the topic it was on when toggled away and back", async () => {
    useKnowledgeStore.getState().openKnowledge("Solar power");
    await vi.waitFor(() => expect(useKnowledgeStore.getState().page?.name).toBe("Solar power"));
    useKnowledgeStore.getState().toggleKnowledge();
    expect(useKnowledgeStore.getState().open).toBe(false);
    useKnowledgeStore.getState().toggleKnowledge();
    expect(useKnowledgeStore.getState().open).toBe(true);
    expect(useKnowledgeStore.getState().topic).toBe("Solar power");
  });

  it("never shows a slow answer for the topic that was left", async () => {
    const pending: Array<{ name: string; resolve: (page: TopicPage) => void }> = [];
    setMockInvokeHandler(
      "knowledge_topic",
      (args) => new Promise<TopicPage>((resolve) => pending.push({ name: String(args?.name), resolve })),
    );

    useKnowledgeStore.getState().showTopic("Solar power");
    useKnowledgeStore.getState().showTopic("Ada Lovelace");
    expect(useKnowledgeStore.getState().page).toBeNull();

    pending[1].resolve(page("Ada Lovelace"));
    await vi.waitFor(() => expect(useKnowledgeStore.getState().page?.name).toBe("Ada Lovelace"));
    pending[0].resolve(page("Solar power"));
    await Promise.resolve();
    await Promise.resolve();
    expect(useKnowledgeStore.getState().page?.name).toBe("Ada Lovelace");
  });

  it("falls back to the list when the topic no longer exists", async () => {
    setMockInvokeHandler("knowledge_topic", () => null);
    useKnowledgeStore.getState().showTopic("Gone");
    await vi.waitFor(() => expect(useKnowledgeStore.getState().topic).toBeNull());
  });

  it("asks the backend to filter, and for everything when the filter is blank", async () => {
    const queries: unknown[] = [];
    setMockInvokeHandler("knowledge_topics", (args) => {
      queries.push(args?.query);
      return [];
    });
    useKnowledgeStore.getState().setFilter("  sol ");
    await vi.waitFor(() => expect(queries).toEqual(["sol"]));
    useKnowledgeStore.getState().setFilter("   ");
    await vi.waitFor(() => expect(queries).toEqual(["sol", null]));
  });

  it("reports a failed load instead of showing an empty library", async () => {
    setMockInvokeHandler("knowledge_overview", () => {
      throw new Error("database is locked");
    });
    await useKnowledgeStore.getState().refresh();
    expect(useKnowledgeStore.getState().error).toContain("database is locked");
    expect(useKnowledgeStore.getState().loading).toBe(false);
  });

  it("treats “not ready yet” as a wait: no error, nothing shown as empty by mistake", async () => {
    for (const command of ["knowledge_sync", "knowledge_overview", "knowledge_topics", "knowledge_topic", "knowledge_for_sources"]) {
      setMockInvokeHandler(command, () => {
        throw new Error("knowledge:not-ready");
      });
    }
    expect(await useKnowledgeStore.getState().sync()).toBe(false);
    await useKnowledgeStore.getState().refresh();
    await useKnowledgeStore.getState().loadBriefs(["/lib/Inbox/a.html"]);
    useKnowledgeStore.getState().showTopic("Solar power");
    await Promise.resolve();
    await Promise.resolve();

    const state = useKnowledgeStore.getState();
    expect(state.error).toBeNull();
    expect(state.ready).toBe(false);
    expect(state.loading).toBe(false);
  });

  it("is ready once the backend answers", async () => {
    expect(await useKnowledgeStore.getState().sync()).toBe(true);
    expect(useKnowledgeStore.getState().ready).toBe(true);
  });

  it("still loads what this Mac has when the sync fails", async () => {
    setMockInvokeHandler("knowledge_sync", () => {
      throw new Error("records folder unreadable");
    });
    await useKnowledgeStore.getState().sync();
    expect(useKnowledgeStore.getState().topics).toHaveLength(2);
  });

  it("loads the row summaries for a listing, and keeps the old ones on failure", async () => {
    setMockInvokeHandler("knowledge_for_sources", (args) => {
      expect(args?.paths).toEqual(["/lib/Inbox/a.html"]);
      return { "/lib/Inbox/a.html": { summary: "About solar.", topics: ["Solar power"], claimCount: 3 } };
    });
    await useKnowledgeStore.getState().loadBriefs(["/lib/Inbox/a.html"]);
    expect(useKnowledgeStore.getState().briefs["/lib/Inbox/a.html"].summary).toBe("About solar.");

    setMockInvokeHandler("knowledge_for_sources", () => {
      throw new Error("nope");
    });
    await useKnowledgeStore.getState().loadBriefs(["/lib/Inbox/a.html"]);
    expect(useKnowledgeStore.getState().briefs["/lib/Inbox/a.html"]).toBeDefined();
  });
});
