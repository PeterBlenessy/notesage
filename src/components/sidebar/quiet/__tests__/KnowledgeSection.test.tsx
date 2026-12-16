// @vitest-environment jsdom
import "@/test/tauri-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, renderWithProviders, screen } from "@/test/component-harness";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import { KnowledgeSection } from "@/components/sidebar/quiet/KnowledgeSection";
import { useFlagStore } from "@/stores/flag-store";
import { useInboxStore } from "@/stores/inbox-store";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import { useKnowledgeDigestStore } from "@/stores/knowledge-digest-store";

describe("KnowledgeSection (sidebar row)", () => {
  beforeEach(() => {
    useFlagStore.setState({ enabled: [] });
    useInboxStore.setState({ dir: "/lib/Inbox", open: false });
    useKnowledgeStore.setState({ open: false, topic: null });
    useKnowledgeDigestStore.setState({ status: "idle" });
    setMockInvokeHandler("knowledge_overview", () => ({ sources: 0, topics: 0, claims: 0 }));
    setMockInvokeHandler("knowledge_topics", () => []);
  });

  it("does not exist until the Labs flag is on", () => {
    renderWithProviders(<KnowledgeSection />);
    expect(screen.queryByTestId("knowledge-row")).toBeNull();

    act(() => useFlagStore.setState({ enabled: ["knowledge"] }));
    expect(screen.getByTestId("knowledge-row").textContent).toBe("Knowledge");
  });

  it("waits for the library root", () => {
    useFlagStore.setState({ enabled: ["knowledge"] });
    useInboxStore.setState({ dir: null });
    renderWithProviders(<KnowledgeSection />);
    expect(screen.queryByTestId("knowledge-row")).toBeNull();
  });

  it("opens and closes the Knowledge screen, by click and by keyboard", () => {
    useFlagStore.setState({ enabled: ["knowledge"] });
    renderWithProviders(<KnowledgeSection />);
    const row = screen.getByTestId("knowledge-row");

    fireEvent.click(row);
    expect(useKnowledgeStore.getState().open).toBe(true);
    expect(row.getAttribute("aria-current")).toBe("page");

    fireEvent.keyDown(row, { key: "Enter" });
    expect(useKnowledgeStore.getState().open).toBe(false);
    fireEvent.keyDown(row, { key: " " });
    expect(useKnowledgeStore.getState().open).toBe(true);
  });

  it("shows a dot only while a document is being read", () => {
    useFlagStore.setState({ enabled: ["knowledge"] });
    renderWithProviders(<KnowledgeSection />);
    expect(screen.queryByTestId("knowledge-running-dot")).toBeNull();
    act(() => useKnowledgeDigestStore.setState({ status: "running" }));
    expect(screen.getByTestId("knowledge-running-dot")).toBeTruthy();
  });

  it("follows the sidebar filter like the other rows", () => {
    useFlagStore.setState({ enabled: ["knowledge"] });
    const { rerender } = renderWithProviders(<KnowledgeSection filter="know" />);
    expect(screen.getByTestId("knowledge-row")).toBeTruthy();
    rerender(<KnowledgeSection filter="budget" />);
    expect(screen.queryByTestId("knowledge-row")).toBeNull();
  });
});
