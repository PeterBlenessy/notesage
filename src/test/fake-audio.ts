import { vi } from "vitest";

/**
 * A stand-in for the `Audio` element the recording player drives. jsdom's own
 * cannot play, load or report a duration; this one does what the tests tell
 * it to and records what the player asked for.
 */
export class FakeAudio extends EventTarget {
  static instances: FakeAudio[] = [];
  src = "";
  preload = "";
  playbackRate = 1;
  paused = true;
  readyState = 0;
  duration = Number.NaN;
  error: { code: number } | null = null;
  private time = 0;
  /** Every position the player set, in order. */
  seeks: number[] = [];
  play = vi.fn(async () => {
    this.paused = false;
    this.dispatchEvent(new Event("play"));
  });
  pause = vi.fn(() => {
    if (this.paused) return;
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
  });
  load = vi.fn();

  constructor() {
    super();
    FakeAudio.instances.push(this);
  }
  get currentTime(): number {
    return this.time;
  }
  set currentTime(value: number) {
    this.time = value;
    this.seeks.push(value);
  }
  removeAttribute(name: string): void {
    if (name === "src") this.src = "";
  }
  /** The file's header has been read. */
  ready(duration: number): void {
    this.readyState = 1;
    this.duration = duration;
    this.dispatchEvent(new Event("loadedmetadata"));
  }
  /** Playback has reached `secs`. */
  tick(secs: number): void {
    this.time = secs;
    this.dispatchEvent(new Event("timeupdate"));
  }
  finish(): void {
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
    this.dispatchEvent(new Event("ended"));
  }
  fail(): void {
    this.error = { code: 4 };
    this.paused = true;
    this.dispatchEvent(new Event("error"));
  }
}

/** Replace `Audio` for the current test; returns a getter for the element made. */
export function installFakeAudio(): () => FakeAudio {
  FakeAudio.instances = [];
  vi.stubGlobal("Audio", FakeAudio);
  return () => {
    const last = FakeAudio.instances[FakeAudio.instances.length - 1];
    if (!last) throw new Error("the player has not created its audio element");
    return last;
  };
}
