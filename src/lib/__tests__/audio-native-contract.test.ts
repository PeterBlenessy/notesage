// What the web layer and the native audio code have to agree on.
//
// Playing a recording back spans three languages, and none of the agreements
// between them is checked by a compiler: the chrome spec is JSON, the
// island's actions are string ids, the localised labels are dictionary keys,
// and the list of playable extensions exists once in TypeScript and once in
// Swift. Each of these has failed in this codebase before in the same way —
// silently, as a control that does nothing or a row that offers something it
// cannot do.
//
// The Swift is read as text rather than run: there is no iOS toolchain in
// this test environment, and `reader-limit-vs-inliner-budget.test.ts` reads
// its Swift constant the same way.
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";
import { AUDIO_RATES, AUDIO_SKIP_SECS, audioChromeSpec } from "@/lib/audio-controller";
import { PLAYABLE_AUDIO_EXTENSIONS } from "@/lib/recording-bundle";

const ROOT = resolve(__dirname, "../../..");
const SOURCES = resolve(ROOT, "src-tauri/crates/tauri-plugin-notesage-ios/ios/Sources");
const swift = (name: string) => readFileSync(resolve(SOURCES, name), "utf8");
const web = (path: string) => readFileSync(resolve(ROOT, path), "utf8");

/** The text of one Swift declaration, from `start` to the first line that
 *  closes it at `indent` spaces. */
function block(source: string, start: string, indent: number): string {
  const at = source.indexOf(start);
  if (at < 0) throw new Error(`Could not find \`${start}\`. If it was renamed, update this test.`);
  const end = source.indexOf(`\n${" ".repeat(indent)}}`, at);
  if (end < 0) throw new Error(`\`${start}\` is not closed.`);
  return source.slice(at, end);
}

describe("playable audio — one list, written twice", () => {
  it("the Swift row rule and the web rule name the same extensions", () => {
    const rule = block(swift("LibraryOrdering.swift"), "func libraryIsAudioFile(", 0);
    const listed = [...rule.matchAll(/"([a-z0-9]+)"/g)].map((m) => m[1]);
    expect(listed.length, "no extensions found in libraryIsAudioFile").toBeGreaterThan(0);
    expect([...listed].sort()).toEqual([...PLAYABLE_AUDIO_EXTENSIONS].sort());
  });

  it("every one of them is something the native listing already calls media", () => {
    const kinds = block(swift("LibraryOrdering.swift"), "static func of(_ name: String)", 4);
    for (const ext of PLAYABLE_AUDIO_EXTENSIONS) {
      // `.aif` is the one spelling the kind table never listed; it is still
      // audio and still plays.
      if (ext === "aif") continue;
      expect(kinds, `.${ext} is playable but not a known media extension`).toContain(`"${ext}"`);
    }
  });
});

describe("the transport's numbers", () => {
  it("skips by the same interval in the app as on the lock screen", () => {
    const match = swift("AudioPlayer.swift").match(/static let skipInterval: Double = (\d+)/);
    expect(match, "AudioPlayer.skipInterval not found").not.toBeNull();
    expect(Number(match?.[1])).toBe(AUDIO_SKIP_SECS);
  });

  it("offers only speeds the native player accepts", () => {
    const source = swift("AudioPlayer.swift");
    const min = Number(source.match(/static let minRate: Float = ([\d.]+)/)?.[1]);
    const max = Number(source.match(/static let maxRate: Float = ([\d.]+)/)?.[1]);
    expect(Number.isFinite(min) && Number.isFinite(max), "rate bounds not found").toBe(true);
    for (const rate of AUDIO_RATES) {
      expect(rate, `${rate}× is outside what AVAudioPlayer plays`).toBeGreaterThanOrEqual(min);
      expect(rate).toBeLessThanOrEqual(max);
    }
  });
});

describe("the island and the web layer speak the same strings", () => {
  const overlay = swift("ChromeOverlay.swift");
  const island = block(overlay, "struct GlassAudioPlayer: View {", 0);

  it("every id the island emits has a handler", () => {
    const emitted = new Set([...island.matchAll(/emit\("(audio-[a-z]+)"\)/g)].map((m) => m[1]));
    for (const id of [...island.matchAll(/button\(\s*"(audio-[a-z]+)"/g)].map((m) => m[1])) emitted.add(id);
    expect(emitted.size, "the island emits nothing").toBeGreaterThan(0);
    const handlers = web("src/components/mobile/useAudioChrome.ts");
    for (const id of emitted) {
      expect(handlers, `the island emits "${id}" and nothing handles it`).toContain(`"${id}"`);
    }
    // And the other way: a handler for an id nothing emits is a dead control.
    for (const id of [...handlers.matchAll(/"(audio-[a-z]+)":/g)].map((m) => m[1])) {
      expect(emitted.has(id), `"${id}" is handled but the island never emits it`).toBe(true);
    }
  });

  it("every label the island reads is one the spec carries, and every one sent is read", () => {
    const read = new Set([...island.matchAll(/label\((?:spec\.playing \? )?"([A-Za-z]+)"(?: : "([A-Za-z]+)")?\)/g)].flatMap((m) => [m[1], m[2]].filter(Boolean)));
    for (const key of [...island.matchAll(/labels\?\["([A-Za-z]+)"\]/g)].map((m) => m[1])) read.add(key);
    const sent = Object.keys(
      audioChromeSpec({ status: "ready", playing: true, rate: 1, durationSecs: 60 })?.labels ?? {},
    );
    expect([...read].sort()).toEqual([...sent].sort());
  });

  it("the spec's fields decode: every key the web sends is a property of the Swift struct", () => {
    const spec = block(overlay, "struct ChromeAudioSpec: Decodable, Equatable {", 0);
    const fields = new Set([...spec.matchAll(/^\s*let (\w+):/gm)].map((m) => m[1]));
    for (const status of ["ready", "loading", "downloading"] as const) {
      const sent = audioChromeSpec({ status, playing: status === "ready", rate: 1, durationSecs: 60 });
      for (const key of Object.keys(sent ?? {})) {
        expect(fields.has(key), `the web sends "${key}" and ChromeAudioSpec has no such field`).toBe(true);
      }
    }
    expect(block(overlay, "struct ChromeSpec: Decodable, Equatable {", 0)).toContain("let bottomAudio: ChromeAudioSpec?");
  });

  it("the native row asks for a Play label the web layer actually pushes", () => {
    const screen = swift("LibraryFolderScreen.swift");
    const keys = [...block(screen, "private func listenLabel(", 4).matchAll(/"([a-z]+\.[A-Za-z.]+)"/g)].map((m) => m[1]);
    expect(keys).toContain("audio.play");
    const pushed = web("src/components/mobile/useNativeLibrary.ts");
    for (const key of keys) {
      expect(pushed, `the native row shows "${key}" but it is never pushed across`).toContain(`"${key}"`);
    }
  });

  it("a tap on the disc of a playable row reaches the audio controller, not read-aloud", () => {
    expect(swift("LibraryBrowsing.swift")).toContain('onOpen?("play", rel, nil)');
    expect(web("src/components/mobile/useNativeLibrary.ts")).toContain('detail.kind === "play"');
  });
});

describe("the native events are the ones the web layer handles", () => {
  it("every event the player emits is a case in the controller", () => {
    const source = swift("AudioPlayer.swift");
    const emitted = new Set([...source.matchAll(/emit\((?:playing \? )?"([a-z]+)"(?: : "([a-z]+)")?\)/g)].flatMap((m) => [m[1], m[2]].filter(Boolean)));
    emitted.add("finished");
    emitted.add("error");
    const controller = web("src/lib/audio-controller.ts");
    for (const event of emitted) {
      expect(controller, `AudioPlayer emits "${event}" and the controller has no case for it`).toContain(`case "${event}":`);
    }
    expect(source).toContain('eventBody("finished")');
    expect(source).toContain('eventBody("error")');
  });

  it("is delivered under the name the web layer listens on", () => {
    expect(swift("NotesageIosPlugin.swift")).toContain('self?.emit("notesage:audio", detail)');
    expect(web("src/lib/ios-api.ts")).toContain('window.addEventListener("notesage:audio", listener)');
  });
});
