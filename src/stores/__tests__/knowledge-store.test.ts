// @vitest-environment jsdom
import "@/test/tauri-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import type { Connection } from "@/lib/ai/connections";

type Options = { workDir: string; model?: string; system?: string };
const completeOnce = vi.fn<(prompt: string, connection: Connection, options: Options) => Promise<string>>();
vi.mock("@/lib/knowledge/complete", async (original) => ({
  ...(await original<typeof import("@/lib/knowledge/complete")>()),
  completeOnce: (prompt: string, connection: Connection, options: Options) =>
    completeOnce(prompt, connection, options),
}));

import { useKnowledgeStore } from "@/stores/knowledge-store";
import { useRoutingStore } from "@/stores/routing-store";
import { useInboxStore } from "@/stores/inbox-store";
import { useRecordingsStore } from "@/stores/recordings-store";
import type { HealthReport, SourceRef, TopicMap, TopicPage, TopicSummary } from "@/lib/knowledge/types";

const TOPICS: TopicSummary[] = [
  { name: "Solar power", kind: "concept", claimCount: 4, sourceCount: 2, lastSeen: "2026-12-01T10:00:00Z" },
  { name: "Ada Lovelace", kind: "person", claimCount: 1, sourceCount: 1, lastSeen: "2026-11-30T08:00:00Z" },
];

function page(name: string): TopicPage {
  return { name, kind: "concept", claims: [], sources: [], related: [], merged: [], fingerprint: "fp", check: null };
}

describe("knowledge-store", () => {
  beforeEach(() => {
    useKnowledgeStore.setState({
      open: false, topic: null, filter: "", topics: [], page: null, error: null, loading: false, briefs: {}, ready: false,
      overview: { sources: 0, topics: 0, claims: 0 },
      view: "topics", health: null, healthLoading: false, checking: null, map: null, mapLoading: false,
    });
    completeOnce.mockReset();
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

  describe("merging and renaming", () => {
    it("merges one topic into another and follows the open page to where it went", async () => {
      const merges: unknown[] = [];
      setMockInvokeHandler("knowledge_merge_topics", (args) => {
        merges.push(args);
        return "Solar power";
      });
      useKnowledgeStore.setState({ open: true, topic: "Photovoltaics", page: page("Photovoltaics") });

      const into = await useKnowledgeStore.getState().mergeTopics("photovoltaics", "solar power");

      expect(into).toBe("Solar power");
      expect(merges).toEqual([{ from: "photovoltaics", into: "solar power" }]);
      // The page that was open no longer exists under its old name.
      expect(useKnowledgeStore.getState().topic).toBe("Solar power");
      await vi.waitFor(() => expect(useKnowledgeStore.getState().page?.name).toBe("Solar power"));
    });

    it("leaves the open page alone when two other topics are merged", async () => {
      setMockInvokeHandler("knowledge_merge_topics", () => "B");
      useKnowledgeStore.setState({ open: true, topic: "Solar power", page: page("Solar power") });
      await useKnowledgeStore.getState().mergeTopics("A", "B");
      expect(useKnowledgeStore.getState().topic).toBe("Solar power");
    });

    it("passes a refused merge on to whoever asked", async () => {
      setMockInvokeHandler("knowledge_merge_topics", () => {
        throw new Error("knowledge:no-topic");
      });
      await expect(useKnowledgeStore.getState().mergeTopics("A", "B")).rejects.toThrow("knowledge:no-topic");
    });

    it("renames, and says so when the new name is another topic already", async () => {
      setMockInvokeHandler("knowledge_rename_topic", (args) => {
        if (args?.newName === "Ada Lovelace") throw new Error("knowledge:topic-exists");
        return String(args?.newName);
      });
      useKnowledgeStore.setState({ open: true, topic: "Solar power", page: page("Solar power") });

      expect(await useKnowledgeStore.getState().renameTopic("Solar power", "Ada Lovelace")).toBe("exists");
      expect(useKnowledgeStore.getState().topic).toBe("Solar power");

      expect(await useKnowledgeStore.getState().renameTopic("Solar power", "Solar energy")).toBe("renamed");
      expect(useKnowledgeStore.getState().topic).toBe("Solar energy");
      await vi.waitFor(() => expect(useKnowledgeStore.getState().page?.name).toBe("Solar energy"));
    });

    it("separates a merged name again", async () => {
      const names: unknown[] = [];
      setMockInvokeHandler("knowledge_unmerge_topic", (args) => {
        names.push(args?.name);
        return true;
      });
      await useKnowledgeStore.getState().unmergeTopic("Photovoltaics");
      expect(names).toEqual(["Photovoltaics"]);
      expect(useKnowledgeStore.getState().topics).toHaveLength(2);
    });
  });

  describe("asking where a topic's documents disagree", () => {
    const connection = {
      id: "c1", provider: "openai", authMethod: "api_key", label: "OpenAI",
      credentials: { type: "api_key" }, config: { model: "gpt-x" },
    } as unknown as Connection;
    const source = (id: string): SourceRef => ({
      id, title: `Doc ${id}`, url: null, kind: "markdown", digestedAt: "2026-12-01T10:00:00Z",
      path: `/lib/${id}.md`, stale: false, missing: false,
    });
    const CONTESTED: TopicPage = {
      ...page("Harbour"),
      fingerprint: "fp-1",
      claims: [
        { text: "The budget is nine million.", quote: "nine million", start: 0, source: source("a") },
        { text: "The budget is twelve million.", quote: "twelve million", start: 0, source: source("b") },
      ],
    };
    function route(to: Connection | null) {
      useRoutingStore.setState({
        getConnectionForUseCase: () => to,
        getModelForUseCase: () => undefined,
      } as unknown as Partial<ReturnType<typeof useRoutingStore.getState>>);
    }
    let saved: Array<Record<string, unknown> | undefined>;
    let audiences: unknown[];

    beforeEach(() => {
      saved = [];
      audiences = [];
      route(connection);
      useInboxStore.setState({ dir: "/lib/Inbox" });
      useKnowledgeStore.setState({ open: true, topic: "Harbour", page: CONTESTED });
      setMockInvokeHandler("knowledge_topic", () => CONTESTED);
      setMockInvokeHandler("knowledge_topic_withheld", (args) => {
        audiences.push(args?.audience);
        return 0;
      });
      setMockInvokeHandler("knowledge_save_topic_check", (args) => {
        saved.push(args);
        return (args?.check as { pairs: unknown[] }).pairs.length;
      });
    });

    it("sends the claims once, stores the pairs against the claims that were sent, and reloads", async () => {
      completeOnce.mockResolvedValue('{"contradictions":[{"a":1,"b":2,"why":"Two different budgets."}]}');

      const outcome = await useKnowledgeStore.getState().checkTopic();

      expect(outcome).toEqual({ status: "done", found: 1 });
      expect(completeOnce).toHaveBeenCalledTimes(1);
      const [prompt, used, options] = completeOnce.mock.calls[0];
      expect(prompt).toContain("1. [document 1] The budget is nine million.");
      expect(used).toBe(connection);
      expect(options.workDir).toBe("/lib/Inbox");
      expect(options.system).toContain("compare statements");
      expect(saved).toEqual([
        {
          name: "Harbour",
          fingerprint: "fp-1",
          check: { model: "OpenAI / gpt-x", pairs: [{ a: 0, b: 1, why: "Two different budgets." }] },
        },
      ]);
      // The lock question was asked for the connection the claims went to.
      expect(audiences).toEqual([{ connection: "c1" }]);
      expect(useKnowledgeStore.getState().checking).toBeNull();
    });

    it("sends the claims the backend gives that connection now, not the ones on screen", async () => {
      completeOnce.mockResolvedValue('{"contradictions":[]}');
      const asked: unknown[] = [];
      // The same claims (the same fingerprint), as fetched for the connection.
      const forConnection: TopicPage = {
        ...CONTESTED,
        claims: CONTESTED.claims.map((claim) => ({ ...claim, text: `${claim.text} (as released)` })),
      };
      setMockInvokeHandler("knowledge_topic", (args) => {
        asked.push(args?.audience ?? null);
        return args?.audience ? forConnection : CONTESTED;
      });

      expect(await useKnowledgeStore.getState().checkTopic()).toEqual({ status: "done", found: 0 });

      expect(asked).toContainEqual({ connection: "c1" });
      const [prompt] = completeOnce.mock.calls[0];
      expect(prompt).toContain("The budget is nine million. (as released)");
    });

    it("sends nothing when what the connection may see is no longer what is on screen", async () => {
      // A project was locked, or a document read, since the page was fetched.
      setMockInvokeHandler("knowledge_topic", (args) =>
        args?.audience ? { ...CONTESTED, fingerprint: "fp-2", claims: CONTESTED.claims.slice(0, 1) } : CONTESTED,
      );
      expect(await useKnowledgeStore.getState().checkTopic()).toEqual({ status: "changed" });
      expect(completeOnce).not.toHaveBeenCalled();
      expect(saved).toEqual([]);

      // The topic is gone altogether.
      setMockInvokeHandler("knowledge_topic", () => null);
      expect(await useKnowledgeStore.getState().checkTopic()).toEqual({ status: "changed" });
      expect(completeOnce).not.toHaveBeenCalled();
      expect(useKnowledgeStore.getState().checking).toBeNull();
    });

    it("sends nothing when a document of the topic is in a project locked to another connection", async () => {
      setMockInvokeHandler("knowledge_topic_withheld", () => 2);
      expect(await useKnowledgeStore.getState().checkTopic()).toEqual({ status: "locked", documents: 2 });
      expect(completeOnce).not.toHaveBeenCalled();
      expect(saved).toEqual([]);
    });

    it("stores nothing when the answer is not an answer, and stores an empty check when nothing was found", async () => {
      completeOnce.mockResolvedValue("I looked and they seem consistent.");
      expect(await useKnowledgeStore.getState().checkTopic()).toEqual({ status: "unreadable" });
      expect(saved).toEqual([]);

      completeOnce.mockResolvedValue('{"contradictions":[]}');
      expect(await useKnowledgeStore.getState().checkTopic()).toEqual({ status: "done", found: 0 });
      expect((saved[0]?.check as { pairs: unknown[] }).pairs).toEqual([]);
    });

    it("says why it cannot start: too few claims, no connection, one that cannot do this", async () => {
      useKnowledgeStore.setState({ page: { ...CONTESTED, claims: CONTESTED.claims.slice(0, 1) } });
      expect(await useKnowledgeStore.getState().checkTopic()).toEqual({ status: "too-few" });

      useKnowledgeStore.setState({ page: CONTESTED });
      route(null);
      expect(await useKnowledgeStore.getState().checkTopic()).toEqual({ status: "no-connection" });

      route({
        ...connection, authMethod: "agent_managed", credentials: { agentBinary: "copilot-language-server" },
      } as unknown as Connection);
      expect(await useKnowledgeStore.getState().checkTopic()).toEqual({ status: "unsupported-connection" });

      useKnowledgeStore.setState({ page: null });
      expect(await useKnowledgeStore.getState().checkTopic()).toEqual({ status: "busy" });
      expect(completeOnce).not.toHaveBeenCalled();
    });

    it("reports a topic that changed under the check, and a model that failed, without leaving it checking", async () => {
      completeOnce.mockResolvedValue('{"contradictions":[]}');
      setMockInvokeHandler("knowledge_save_topic_check", () => {
        throw new Error("knowledge:changed");
      });
      expect(await useKnowledgeStore.getState().checkTopic()).toEqual({ status: "changed" });

      completeOnce.mockRejectedValue(new Error("429 rate limited"));
      expect(await useKnowledgeStore.getState().checkTopic()).toEqual({ status: "failed", error: "429 rate limited" });
      expect(useKnowledgeStore.getState().checking).toBeNull();
    });

    it("is one check at a time", async () => {
      let release: (answer: string) => void = () => {};
      completeOnce.mockImplementation(() => new Promise<string>((resolve) => (release = resolve)));
      const first = useKnowledgeStore.getState().checkTopic();
      await vi.waitFor(() => expect(useKnowledgeStore.getState().checking).toBe("Harbour"));
      expect(await useKnowledgeStore.getState().checkTopic()).toEqual({ status: "busy" });
      // The model is asked only after the backend has said what may be sent.
      await vi.waitFor(() => expect(completeOnce).toHaveBeenCalledTimes(1));
      release('{"contradictions":[]}');
      expect(await first).toEqual({ status: "done", found: 0 });
    });

    it("forgets a stored check", async () => {
      const cleared: unknown[] = [];
      setMockInvokeHandler("knowledge_clear_topic_check", (args) => {
        cleared.push(args?.name);
        return true;
      });
      await useKnowledgeStore.getState().clearCheck();
      expect(cleared).toEqual(["Harbour"]);
    });
  });

  describe("the map", () => {
    const MAP: TopicMap = {
      topics: TOPICS,
      links: [{ a: "Solar power", b: "Ada Lovelace", shared: 1 }],
      totalTopics: 2,
      totalLinks: 1,
    };

    it("loads when the map is shown, with a limit on what is asked for", async () => {
      const asked: unknown[] = [];
      setMockInvokeHandler("knowledge_topic_map", (args) => {
        asked.push(args);
        return MAP;
      });
      useKnowledgeStore.setState({ open: true });

      useKnowledgeStore.getState().showView("map");

      expect(useKnowledgeStore.getState().view).toBe("map");
      await vi.waitFor(() => expect(useKnowledgeStore.getState().map).toEqual(MAP));
      expect(useKnowledgeStore.getState().mapLoading).toBe(false);
      expect(asked).toEqual([{ maxTopics: 150, maxLinks: 1500 }]);
    });

    it("is drawn again after anything changes while it is on screen, and not otherwise", async () => {
      let asked = 0;
      setMockInvokeHandler("knowledge_topic_map", () => {
        asked += 1;
        return MAP;
      });
      useKnowledgeStore.setState({ open: true, view: "map" });
      await useKnowledgeStore.getState().refresh();
      await vi.waitFor(() => expect(asked).toBe(1));

      useKnowledgeStore.setState({ view: "topics" });
      await useKnowledgeStore.getState().refresh();
      expect(asked).toBe(1);
    });

    it("keeps the last map and stops waiting when it cannot be read", async () => {
      setMockInvokeHandler("knowledge_topic_map", () => {
        throw new Error("locked");
      });
      useKnowledgeStore.setState({ open: true, view: "map", map: MAP });

      await useKnowledgeStore.getState().loadMap();

      expect(useKnowledgeStore.getState().map).toEqual(MAP);
      expect(useKnowledgeStore.getState().mapLoading).toBe(false);
    });
  });

  describe("what needs looking at", () => {
    const HEALTH: HealthReport = {
      counts: { sources: 3, missing: 1, stale: 0, withoutClaims: 0, skipped: 0, unreadable: 0, newer: 0, notDownloaded: 0, rejected: 0 },
      missing: [], stale: [], withoutClaims: [], skipped: [], duplicates: [], merges: [], disagreements: [],
    };

    it("loads when the review list is shown, and leaves an open topic to show it", async () => {
      setMockInvokeHandler("knowledge_health", () => HEALTH);
      useKnowledgeStore.setState({ open: true, topic: "Solar power", page: page("Solar power") });

      useKnowledgeStore.getState().showView("review");

      expect(useKnowledgeStore.getState().view).toBe("review");
      expect(useKnowledgeStore.getState().topic).toBeNull();
      await vi.waitFor(() => expect(useKnowledgeStore.getState().health).toEqual(HEALTH));
      expect(useKnowledgeStore.getState().healthLoading).toBe(false);
    });

    it("is asked again after anything changes while it is on screen", async () => {
      let asked = 0;
      setMockInvokeHandler("knowledge_health", () => {
        asked += 1;
        return HEALTH;
      });
      useKnowledgeStore.setState({ open: true, view: "review" });
      await useKnowledgeStore.getState().refresh();
      await vi.waitFor(() => expect(asked).toBe(1));

      // Not while the topics are showing: the report is not free.
      useKnowledgeStore.setState({ view: "topics" });
      await useKnowledgeStore.getState().refresh();
      expect(asked).toBe(1);
    });

    it("forgets documents one by one, counts the ones that would not go, and refreshes once", async () => {
      const forgotten: unknown[] = [];
      let overviews = 0;
      setMockInvokeHandler("knowledge_overview", () => {
        overviews += 1;
        return { sources: 1, topics: 1, claims: 1 };
      });
      setMockInvokeHandler("knowledge_forget_source", (args) => {
        if (args?.id === "b") throw new Error("record is read-only");
        forgotten.push(args?.id);
        return undefined;
      });

      expect(await useKnowledgeStore.getState().forgetSources(["a", "b", "c"])).toBe(1);
      expect(forgotten).toEqual(["a", "c"]);
      expect(overviews).toBe(1);

      await useKnowledgeStore.getState().forgetSource("d");
      expect(forgotten).toEqual(["a", "c", "d"]);
    });
  });
});
