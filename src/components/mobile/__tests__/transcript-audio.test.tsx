// @vitest-environment jsdom
import "@/test/tauri-mock";
import { useRef } from "react";
import { describe, it, expect, beforeEach } from "vitest";
import { act, render } from "@testing-library/react";
import { setMockInvokeHandler } from "@/test/tauri-mock";
import { useMobileStore } from "@/stores/mobile-store";
import { renderTranscriptBody, type Segment } from "@/lib/transcription/segments";
import {
  AUDIO_CURRENT_ATTR,
  cueAt,
  cueForTarget,
  indexTranscript,
  markerSeconds,
  useTranscriptAudio,
} from "@/components/mobile/transcript-audio";

const AUDIO = "Recordings/Standup/audio.m4a";

/** A transcript body as the Mac writes it, turned into the paragraphs the
 *  Reader would render. Built from `renderTranscriptBody` itself, so a change
 *  to the marker format on the Mac fails HERE rather than on a phone. */
function transcriptHtml(segments: Segment[]): string {
  return renderTranscriptBody(segments, { me: "Peter", others: "Anna" })
    .trim()
    .split("\n\n")
    .map((paragraph) =>
      `<p>${paragraph.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/\n/g, " ")}</p>`,
    )
    .join("\n");
}

const TURNS: Segment[] = [
  { start: 0, end: 4, text: "Shall we start?", speaker: "me" },
  { start: 5, end: 12, text: "Yes. The release went out on Friday.", speaker: "others" },
  { start: 75, end: 80, text: "And the phone build?", speaker: "me" },
  { start: 3725, end: 3730, text: "That is everything.", speaker: "others" },
];

describe("reading the markers out of a transcript", () => {
  it("reads the time a paragraph is marked with", () => {
    expect(markerSeconds("[00:00:05] Yes.")).toBe(5);
    expect(markerSeconds("Anna [00:01:15] And then")).toBe(75);
    expect(markerSeconds("Peter [01:02:05] That is everything.")).toBe(3725);
  });

  it("ignores a time that is not the paragraph's heading", () => {
    expect(markerSeconds("Nothing here.")).toBeNull();
    // A sentence that happens to quote a marker, far into the paragraph.
    const quoted = `${"We talked for a long time about the schedule and about who would be there. ".repeat(2)}[00:10:00]`;
    expect(markerSeconds(quoted)).toBeNull();
    // Not a clock.
    expect(markerSeconds("[00:75:00] nonsense")).toBeNull();
  });

  it("indexes every speaker turn of a transcript the Mac wrote", () => {
    const root = document.createElement("article");
    root.innerHTML = `<h1>Standup</h1>${transcriptHtml(TURNS)}<p>A note the user added, with no marker.</p>`;
    expect(indexTranscript(root).map((cue) => cue.secs)).toEqual([0, 5, 75, 3725]);
  });

  it("finds the paragraph being heard: the last marker already reached", () => {
    const root = document.createElement("article");
    root.innerHTML = transcriptHtml(TURNS);
    const cues = indexTranscript(root);
    expect(cueAt(cues, 0)?.secs).toBe(0);
    expect(cueAt(cues, 4.9)?.secs).toBe(0);
    expect(cueAt(cues, 5)?.secs).toBe(5);
    expect(cueAt(cues, 74)?.secs).toBe(5);
    expect(cueAt(cues, 9000)?.secs).toBe(3725);
    expect(cueAt([], 10)).toBeNull();
    // Before the first marker there is nothing to point at.
    expect(cueAt(cues.slice(1), 2)).toBeNull();
  });

  it("maps a tap to its paragraph, and leaves links and unmarked paragraphs alone", () => {
    const root = document.createElement("article");
    root.innerHTML = `${transcriptHtml(TURNS)}<p id="plain">No marker.</p><p>[00:20:00] See <a href="https://example.com">the notes</a>.</p>`;
    const cues = indexTranscript(root);
    const strong = root.querySelectorAll("strong")[1];
    expect(cueForTarget(cues, strong)?.secs).toBe(5);
    expect(cueForTarget(cues, root.querySelector("#plain"))).toBeNull();
    expect(cueForTarget(cues, root.querySelector("a"))).toBeNull();
    expect(cueForTarget(cues, root)).toBeNull();
    expect(cueForTarget(cues, null)).toBeNull();
  });
});

function Transcript({ html, audioRelPath }: { html: string; audioRelPath: string | null }) {
  const ref = useRef<HTMLElement | null>(null);
  useTranscriptAudio(ref, html, audioRelPath);
  return <article ref={ref} data-testid="article" dangerouslySetInnerHTML={{ __html: html }} />;
}

describe("a transcript wired to its recording", () => {
  let seeks: number[];
  beforeEach(() => {
    useMobileStore.getState().reset();
    seeks = [];
    setMockInvokeHandler("ios_audio_seek", (args) => {
      seeks.push((args as { position: number }).position);
      return null;
    });
  });

  const playing = (positionSecs: number, relPath = AUDIO) =>
    act(() => {
      useMobileStore.getState().setAudio(null);
      useMobileStore.getState().setAudio({
        relPath,
        rowRelPath: "Recordings/Standup",
        title: "Standup",
        status: "ready",
        playing: true,
        positionSecs,
        durationSecs: 4000,
        rate: 1,
      });
    });

  const current = (container: HTMLElement) =>
    [...container.querySelectorAll(`[${AUDIO_CURRENT_ATTR}]`)].map((el) => el.textContent);

  it("is inert until its own recording plays — reading a transcript stays reading", () => {
    const { container } = render(<Transcript html={transcriptHtml(TURNS)} audioRelPath={AUDIO} />);
    container.querySelectorAll("p")[1].click();
    expect(seeks).toEqual([]);
    expect(current(container)).toEqual([]);
    // Another recording playing is not this transcript's business either.
    playing(10, "Recordings/Other/audio.m4a");
    container.querySelectorAll("p")[1].click();
    expect(seeks).toEqual([]);
    expect(current(container)).toEqual([]);
  });

  it("marks the paragraph being heard and moves it as the recording plays", () => {
    const { container } = render(<Transcript html={transcriptHtml(TURNS)} audioRelPath={AUDIO} />);
    playing(6);
    expect(current(container)).toHaveLength(1);
    expect(current(container)[0]).toContain("The release went out on Friday.");
    act(() => useMobileStore.getState().setAudio({ positionSecs: 76 }));
    expect(current(container)).toHaveLength(1);
    expect(current(container)[0]).toContain("And the phone build?");
    // Playback over: nothing stays marked.
    act(() => useMobileStore.getState().setAudio(null));
    expect(current(container)).toEqual([]);
  });

  it("seeks to a paragraph's time when it is tapped", () => {
    const { container } = render(<Transcript html={transcriptHtml(TURNS)} audioRelPath={AUDIO} />);
    playing(0);
    container.querySelectorAll("p")[2].click();
    expect(seeks).toEqual([75]);
    expect(useMobileStore.getState().audio?.positionSecs).toBe(75);
  });

  it("never makes an ordinary note tappable", () => {
    const { container } = render(<Transcript html={"<p>[00:01:00] A note that quotes a time.</p>"} audioRelPath={null} />);
    playing(70);
    container.querySelector("p")?.click();
    expect(seeks).toEqual([]);
    expect(current(container)).toEqual([]);
  });
});
