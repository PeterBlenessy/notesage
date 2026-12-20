import { beforeEach, describe, expect, it } from "vitest";
import { knowledgeAskTier, rememberKnowledgeAsk } from "@/lib/knowledge/ask-permission";
import { usePermissionStore } from "@/stores/permission-store";

// A yes to `search_knowledge` lets one AI provider see claims and quotes from
// the user's documents. It is remembered for the connection it was said to,
// and for no other.
describe("remembering a yes to searching Knowledge", () => {
  beforeEach(() => {
    usePermissionStore.setState({ toolCallSession: new Set<string>(), toolCallAlways: [] });
  });

  it("asks until the user has answered", () => {
    expect(knowledgeAskTier("local")).toBe("none");
    expect(knowledgeAskTier(null)).toBe("none");
    expect(knowledgeAskTier(undefined)).toBe("none");
    expect(knowledgeAskTier("")).toBe("none");
  });

  it("keeps a yes for the session to the connection it was said to", () => {
    rememberKnowledgeAsk("session", "local");

    expect(knowledgeAskTier("local")).toBe("session");
    expect(knowledgeAskTier("cloud")).toBe("none");
    expect(knowledgeAskTier(null)).toBe("none");

    // A new session starts with an empty set: the yes was not persisted.
    usePermissionStore.setState({ toolCallSession: new Set<string>() });
    expect(knowledgeAskTier("local")).toBe("none");
  });

  it("keeps an always to the connection it was said to, where Settings lists it", () => {
    rememberKnowledgeAsk("always", "local");

    expect(knowledgeAskTier("local")).toBe("always");
    expect(knowledgeAskTier("cloud")).toBe("none");
    expect(knowledgeAskTier(null)).toBe("none");
    expect(usePermissionStore.getState().toolCallAlways).toEqual([
      expect.objectContaining({ toolName: "search_knowledge", connectionId: "local", projectRoot: null }),
    ]);

    usePermissionStore.getState().removeToolAlways("search_knowledge", "local", null);
    expect(knowledgeAskTier("local")).toBe("none");
  });

  it("remembers nothing for a turn whose connection is not known", () => {
    rememberKnowledgeAsk("session", null);
    rememberKnowledgeAsk("always", undefined);

    expect(usePermissionStore.getState().toolCallSession.size).toBe(0);
    expect(usePermissionStore.getState().toolCallAlways).toEqual([]);
    expect(knowledgeAskTier("local")).toBe("none");
  });

  it("is not opened by an approval stored for every connection", () => {
    // The shape every other built-in tool is stored in. The store's own match
    // reads "no connection" as "any"; for this tool that would let a chat
    // with a cloud provider search on a yes said to a local model.
    usePermissionStore.getState().allowToolAlways("search_knowledge", null, null);
    usePermissionStore.getState().allowToolSession("search_knowledge");

    expect(knowledgeAskTier("cloud")).toBe("none");
    expect(knowledgeAskTier("local")).toBe("none");
  });

  it("is not opened by an approval of another tool on the same connection", () => {
    usePermissionStore.getState().allowToolAlways("read_file", "local", null);
    usePermissionStore.getState().allowToolSession("web_search");

    expect(knowledgeAskTier("local")).toBe("none");
  });
});
