// @vitest-environment jsdom
import "@/test/tauri-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test/component-harness";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import { KnowledgeView } from "@/components/knowledge/KnowledgeView";
import { MAP_LINK_LIMIT, MAP_TOPIC_LIMIT, useKnowledgeStore } from "@/stores/knowledge-store";
import { localDay, resetKnowledgeDigestForTests, useKnowledgeDigestStore } from "@/stores/knowledge-digest-store";
import { useFlagStore } from "@/stores/flag-store";
import { useInboxStore } from "@/stores/inbox-store";
import type { TopicKind, TopicMap, TopicPage, TopicSummary } from "@/lib/knowledge/types";

vi.mock("@/hooks/useFileOperations", () => ({
  useFileOperations: () => ({ openFile: vi.fn(async () => undefined) }),
}));

function topic(name: string, kind: TopicKind, sourceCount: number): TopicSummary {
  return { name, kind, sourceCount, claimCount: sourceCount + 1, lastSeen: "2026-12-01T10:00:00Z" };
}

const MAP: TopicMap = {
  topics: [
    topic("Riksbanken", "organization", 4),
    topic("Fed", "organization", 2),
    topic("Sverige", "place", 2),
    topic("Inflation", "concept", 1),
    topic("Havet", "place", 1),
  ],
  links: [
    { a: "Riksbanken", b: "Fed", shared: 2 },
    { a: "Riksbanken", b: "Sverige", shared: 1 },
    { a: "Fed", b: "Inflation", shared: 1 },
  ],
  totalTopics: 5,
  totalLinks: 3,
};

const PAGE: TopicPage = {
  name: "Riksbanken", kind: "organization", claims: [], sources: [], related: [], merged: [], fingerprint: "fp", check: null,
};

let served: TopicMap;
let asked: Array<Record<string, unknown> | undefined>;

const node = (name: string) => {
  const found = screen.getAllByTestId("knowledge-map-node").find((element) => element.getAttribute("data-name") === name);
  if (!found) throw new Error(`No dot for ${name}`);
  return found;
};
const litNames = () =>
  screen.getAllByTestId("knowledge-map-node").filter((element) => element.hasAttribute("data-lit")).map((element) => element.getAttribute("data-name"));
const strongEdges = () => screen.getAllByTestId("knowledge-map-edge").filter((element) => element.hasAttribute("data-strong")).length;

async function mountMap() {
  renderWithProviders(<KnowledgeView />);
  fireEvent.click(await screen.findByTestId("knowledge-view-map"));
}

beforeEach(() => {
  resetKnowledgeDigestForTests();
  served = MAP;
  asked = [];
  useFlagStore.setState({ enabled: ["knowledge"] });
  useInboxStore.setState({ dir: "/lib/Inbox", open: false });
  useKnowledgeStore.setState({
    open: true, topic: null, filter: "", topics: [], page: null, error: null, loading: false, briefs: {},
    overview: { sources: 0, topics: 0, claims: 0 },
    view: "topics", health: null, healthLoading: false, checking: null, map: null, mapLoading: false,
  });
  useKnowledgeDigestStore.setState({
    autoProcess: false, dailyLimit: 30, usage: { day: localDay(), count: 0 },
    status: "idle", current: null, pending: 0, savedThisSession: 0, lastError: null, retryAt: 0,
    gaveUp: 0, includeTranscripts: false, includeLibrary: false, includePdfs: true, excludedFolders: [],
  });
  const overview = { sources: 6, topics: 5, claims: 12 };
  setMockInvokeHandler("knowledge_sync", () => overview);
  setMockInvokeHandler("knowledge_overview", () => overview);
  setMockInvokeHandler("knowledge_topics", () => MAP.topics);
  setMockInvokeHandler("knowledge_candidates", () => []);
  setMockInvokeHandler("knowledge_topic", (args) => ({ ...PAGE, name: String(args?.name) }));
  setMockInvokeHandler("knowledge_topic_map", (args) => {
    asked.push(args);
    return served;
  });
});

describe("the map of topics", () => {
  it("draws every topic and every link, and says what it shows", async () => {
    await mountMap();

    await screen.findByTestId("knowledge-map");
    expect(asked[0]).toEqual({ maxTopics: MAP_TOPIC_LIMIT, maxLinks: MAP_LINK_LIMIT });
    expect(screen.getAllByTestId("knowledge-map-node")).toHaveLength(5);
    expect(screen.getAllByTestId("knowledge-map-edge")).toHaveLength(3);
    expect(screen.getAllByTestId("knowledge-map-group")).toHaveLength(3);
    expect(screen.getAllByTestId("knowledge-map-kind").map((element) => element.textContent)).toEqual([
      "Organisation 2",
      "Place 2",
      "Idea 1",
    ]);
    const caption = screen.getByTestId("knowledge-map-caption").textContent ?? "";
    expect(caption).toContain("A line joins two topics that were found in the same document.");
    // What is absent is said: one topic is linked to nothing.
    expect(caption).toContain("1 topic shares a document with no other.");
    expect(caption).not.toContain("most used of");
    // The reading controls belong to the list, not to the picture.
    expect(screen.queryByTestId("knowledge-digest-status")).toBeNull();
    expect(node("Riksbanken").getAttribute("aria-label")).toBe("Riksbanken, Organisation, 4 documents, linked to 2 topics");
    expect(node("Havet").getAttribute("aria-label")).toBe("Havet, Place, 1 document, linked to 0 topics");
  });

  it("says how much it leaves out when the knowledge is larger than the picture", async () => {
    served = { ...MAP, totalTopics: 340, totalLinks: 9000 };
    await mountMap();
    const caption = (await screen.findByTestId("knowledge-map-caption")).textContent ?? "";
    expect(caption).toContain("Showing the 5 most used of 340 topics.");
    expect(caption).toContain("Only the 3 strongest of 9000 links are drawn.");
  });

  it("lights up what a picked topic shares documents with, and leads on from there", async () => {
    await mountMap();
    await screen.findByTestId("knowledge-map");
    expect(screen.getByTestId("knowledge-map-hint").textContent).toContain("Pick a topic");
    expect(litNames()).toEqual([]);

    fireEvent.click(node("Riksbanken"));

    expect(node("Riksbanken").getAttribute("aria-pressed")).toBe("true");
    expect(litNames().sort()).toEqual(["Fed", "Riksbanken", "Sverige"]);
    expect(strongEdges()).toBe(2);
    const picked = screen.getByTestId("knowledge-map-picked");
    expect(picked.textContent).toContain("Riksbanken");
    expect(picked.textContent).toContain("Organisation · 4 documents · 5 claims");
    // Most shared first.
    expect(within(picked).getAllByTestId("knowledge-map-shared").map((chip) => chip.textContent)).toEqual([
      "Fed2, 2 shared documents",
      "Sverige1, 1 shared document",
    ]);

    // On to a neighbour without leaving the map.
    fireEvent.click(within(picked).getAllByTestId("knowledge-map-shared")[0]);
    expect(node("Fed").getAttribute("aria-pressed")).toBe("true");
    expect(litNames().sort()).toEqual(["Fed", "Inflation", "Riksbanken"]);

    fireEvent.click(node("Havet"));
    expect(screen.getByTestId("knowledge-map-picked").textContent).toContain("Shares a document with no other topic on the map.");
    expect(strongEdges()).toBe(0);
  });

  it("opens the picked topic, and comes back to the map from it", async () => {
    await mountMap();
    await screen.findByTestId("knowledge-map");
    fireEvent.click(node("Riksbanken"));
    fireEvent.click(screen.getByTestId("knowledge-map-open"));

    await screen.findByTestId("knowledge-topic");
    expect(useKnowledgeStore.getState().topic).toBe("Riksbanken");
    const back = screen.getByTestId("knowledge-back");
    expect(back.textContent).toBe("Back to the map");
    fireEvent.click(back);
    await screen.findByTestId("knowledge-map");
    expect(useKnowledgeStore.getState().view).toBe("map");
  });

  it("can be walked with the keyboard: arrows around the ring, Enter to pick, Enter again to open", async () => {
    await mountMap();
    await screen.findByTestId("knowledge-map");
    // One stop for Tab, not one per topic.
    const stops = screen.getAllByTestId("knowledge-map-node").filter((element) => element.getAttribute("tabindex") === "0");
    expect(stops.map((element) => element.getAttribute("data-name"))).toEqual(["Riksbanken"]);

    node("Riksbanken").focus();
    fireEvent.keyDown(node("Riksbanken"), { key: "ArrowRight" });
    expect(document.activeElement).toBe(node("Fed"));
    expect(node("Fed").getAttribute("tabindex")).toBe("0");
    expect(node("Riksbanken").getAttribute("tabindex")).toBe("-1");
    // Looking at a topic shows its links before anything is picked.
    expect(litNames().sort()).toEqual(["Fed", "Inflation", "Riksbanken"]);

    fireEvent.keyDown(node("Fed"), { key: "ArrowLeft" });
    fireEvent.keyDown(node("Riksbanken"), { key: "ArrowLeft" });
    expect(document.activeElement).toBe(node("Inflation"));

    fireEvent.keyDown(node("Inflation"), { key: "Enter" });
    expect(node("Inflation").getAttribute("aria-pressed")).toBe("true");
    expect(useKnowledgeStore.getState().topic).toBeNull();
    fireEvent.keyDown(node("Inflation"), { key: "Enter" });
    await waitFor(() => expect(useKnowledgeStore.getState().topic).toBe("Inflation"));
  });

  it("lets go of the picked topic on Escape, then leaves the map, then the screen", async () => {
    await mountMap();
    await screen.findByTestId("knowledge-map");
    fireEvent.click(node("Riksbanken"));
    node("Riksbanken").focus();

    fireEvent.keyDown(node("Riksbanken"), { key: "Escape" });
    expect(screen.queryByTestId("knowledge-map-picked")).toBeNull();
    expect(useKnowledgeStore.getState().view).toBe("map");

    fireEvent.keyDown(node("Riksbanken"), { key: "Escape" });
    await waitFor(() => expect(useKnowledgeStore.getState().view).toBe("topics"));
    expect(useKnowledgeStore.getState().open).toBe(true);
  });

  it("finds a topic by name and picks it on Enter", async () => {
    await mountMap();
    const find = await screen.findByTestId("knowledge-map-find");

    fireEvent.change(find, { target: { value: "sver" } });
    expect(litNames()).toEqual(["Sverige"]);
    expect(screen.getByTestId("knowledge-map-matches").textContent).toBe("1 topic on the map");
    fireEvent.keyDown(find, { key: "Enter" });
    expect(node("Sverige").getAttribute("aria-pressed")).toBe("true");

    fireEvent.change(find, { target: { value: "zzz" } });
    expect(screen.getByTestId("knowledge-map-matches").textContent).toBe("No topic on the map matches “zzz”.");
  });

  it("empties its own find box on Escape, and touches neither the topic filter nor the screen", async () => {
    await mountMap();
    const find = (await screen.findByTestId("knowledge-map-find")) as HTMLInputElement;
    useKnowledgeStore.setState({ filter: "rates" });
    fireEvent.change(find, { target: { value: "sver" } });
    find.focus();

    fireEvent.keyDown(find, { key: "Escape" });
    expect(find.value).toBe("");
    expect(screen.queryByTestId("knowledge-map-matches")).toBeNull();
    expect(useKnowledgeStore.getState().filter).toBe("rates");
    expect(useKnowledgeStore.getState().view).toBe("map");

    // Empty, the key is the screen's again.
    fireEvent.keyDown(find, { key: "Escape" });
    await waitFor(() => expect(useKnowledgeStore.getState().view).toBe("topics"));
  });

  it("says the picked topic's name and counts aloud, not its whole card", async () => {
    await mountMap();
    await screen.findByTestId("knowledge-map");
    const announce = screen.getByTestId("knowledge-map-announce");
    expect(announce.getAttribute("aria-live")).toBe("polite");
    expect(announce.textContent).toBe("");

    fireEvent.click(node("Riksbanken"));
    expect(announce.textContent).toContain("Riksbanken");
    expect(announce.querySelector("button")).toBeNull();
    // The card with its buttons is not inside anything that is read out.
    expect(screen.getByTestId("knowledge-map-picked").closest("[aria-live]")).toBeNull();
  });

  it("does not lay the map out again when asked for a map that has not changed", async () => {
    await mountMap();
    await screen.findByTestId("knowledge-map");
    const before = useKnowledgeStore.getState().map;
    served = structuredClone(MAP);
    await useKnowledgeStore.getState().loadMap();
    expect(useKnowledgeStore.getState().map).toBe(before);

    served = { ...MAP, totalTopics: MAP.totalTopics + 1 };
    await useKnowledgeStore.getState().loadMap();
    expect(useKnowledgeStore.getState().map).not.toBe(before);
  });

  it("keeps what was picked when the knowledge changes under it, and drops it when the topic is gone", async () => {
    await mountMap();
    await screen.findByTestId("knowledge-map");
    fireEvent.click(node("Fed"));

    served = { ...MAP, topics: [topic("Nytt", "event", 9), ...MAP.topics], totalTopics: 6 };
    await useKnowledgeStore.getState().refresh();
    await waitFor(() => expect(screen.getAllByTestId("knowledge-map-node")).toHaveLength(6));
    expect(node("Fed").getAttribute("aria-pressed")).toBe("true");

    served = { topics: [topic("Nytt", "event", 9), topic("Havet", "place", 1)], links: [], totalTopics: 2, totalLinks: 0 };
    await useKnowledgeStore.getState().refresh();
    await waitFor(() => expect(screen.getAllByTestId("knowledge-map-node")).toHaveLength(2));
    expect(screen.queryByTestId("knowledge-map-picked")).toBeNull();
  });

  it("says so when there is nothing to draw", async () => {
    served = { topics: [topic("Alone", "person", 1)], links: [], totalTopics: 1, totalLinks: 0 };
    await mountMap();
    expect((await screen.findByTestId("knowledge-map-empty")).textContent).toContain("Nothing to draw yet");
    expect(screen.queryByTestId("knowledge-map")).toBeNull();
  });
});
