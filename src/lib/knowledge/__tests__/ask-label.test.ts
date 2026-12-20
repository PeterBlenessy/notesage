import { describe, it, expect, afterEach } from "vitest";
import { setLocale } from "@/lib/i18n";
import { formatAcpToolName, formatToolLabel } from "@/lib/ai/acp-utils";
import { describeKnowledgeAsk, isKnowledgeAskTool, knowledgeAskLabel } from "../ask-label";

afterEach(() => {
  // `setLocale` changes module state that later tests in this file would see.
  setLocale("en");
});

describe("how a search of the knowledge is put to the user", () => {
  it("recognises the tool by its name", () => {
    expect(isKnowledgeAskTool("search_knowledge")).toBe(true);
    expect(isKnowledgeAskTool("Search_Knowledge")).toBe(true);
    expect(isKnowledgeAskTool("web_search")).toBe(false);
    expect(isKnowledgeAskTool("skill__ask_knowledge")).toBe(false);
  });

  it("says what is searched for and where the answer goes", () => {
    setLocale("en");
    const described = describeKnowledgeAsk({ query: "policy rate", limit: 5 });

    expect(described.title).toBe("Search your knowledge for “policy rate”");
    expect(described.note).toContain("claims, quotes");
    expect(described.note).toContain("is sent to the AI connection this chat uses");
  });

  it("words a topic, a query with a topic, and a request with neither", () => {
    setLocale("en");

    expect(describeKnowledgeAsk({ topic: "Riksbanken" }).title).toBe("List what your knowledge says about “Riksbanken”");
    expect(describeKnowledgeAsk({ query: "rate", topic: "Riksbanken" }).title).toBe(
      "Search your knowledge for “rate” and list the topic “Riksbanken”",
    );
    expect(describeKnowledgeAsk({}).title).toBe("Search your knowledge");
    expect(describeKnowledgeAsk(undefined).title).toBe("Search your knowledge");
    expect(describeKnowledgeAsk({ query: 42 }).title).toBe("Search your knowledge");
  });

  it("keeps a long or multi-line query to one short line", () => {
    setLocale("en");
    const title = describeKnowledgeAsk({ query: `first line\nsecond line ${"x".repeat(300)}` }).title;

    expect(title).not.toContain("\n");
    expect(title).toContain("first line second line");
    expect(title.length).toBeLessThan(120);
    expect(title).toContain("…");
  });

  it("is in Swedish when the app is", () => {
    setLocale("sv");

    expect(describeKnowledgeAsk({ query: "styrränta" }).title).toBe("Sök i din kunskap efter ”styrränta”");
    expect(describeKnowledgeAsk({ topic: "Riksbanken" }).title).toBe("Lista vad din kunskap säger om ”Riksbanken”");
    expect(describeKnowledgeAsk({ query: "x" }).note).toContain("skickas till AI-anslutningen");
    expect(knowledgeAskLabel({ query: "styrränta" })).toBe("Söker i din kunskap: ”styrränta”");
  });

  it("labels the tool-call line with the query, or the topic, or neither", () => {
    setLocale("en");

    expect(knowledgeAskLabel({ query: "policy rate" })).toBe("Searching your knowledge: “policy rate”");
    expect(knowledgeAskLabel({ topic: "Riksbanken" })).toBe("Searching your knowledge: “Riksbanken”");
    expect(knowledgeAskLabel({})).toBe("Searching your knowledge");
  });

  it("is what the chat's tool-call label and the agent tool name use", () => {
    setLocale("en");

    expect(formatToolLabel("search_knowledge", { query: "policy rate" })).toBe(
      "Searching your knowledge: “policy rate”",
    );
    expect(formatToolLabel("search_knowledge", {})).toBe("Searching your knowledge");
    expect(formatAcpToolName("search_knowledge")).toBe("Searching your knowledge");
    // Never the raw tool name.
    expect(formatToolLabel("search_knowledge", { query: "x" })).not.toContain("search_knowledge");
  });
});
