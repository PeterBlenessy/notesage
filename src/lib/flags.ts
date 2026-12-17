/**
 * Feature flags — the single binary's replacement for the alpha channel
 * (PRD `docs/prds/2026-08-15-single-binary-feature-flags.md`).
 *
 * "Alpha" used to mean two unrelated things at once: which binary you
 * received, and what was turned on inside it. Everyone now gets the same
 * build; experimental behaviour ships in it, off, and is opted into here.
 *
 * The registry is the join key for everything else — the Labs panel row, the
 * the graduation decision address a flag by the same id. Adding a flag means adding an entry here;
 * `FlagId` derives from it, so a typo at a call site is a type error rather
 * than a silently-never-enabled feature.
 */

/** How finished a flagged feature is. Shown as a badge in the Labs panel. */
export type FlagStage = "experimental" | "beta";

export interface FlagSpec {
  /** `experimental` — may change or vanish. `beta` — close to graduating. */
  stage: FlagStage;
  /** One line, user-facing. This is the Labs panel's description. */
  summary: string;
  /**
   * What to do next, when a flag does not act on its own.
   *
   * Most flags change behaviour the moment they are on and need nothing here.
   * A flag that merely REVEALS a control somewhere else needs this or it is a
   * dead end: the switch reports success, nothing visibly happens, and the
   * user has no way to tell an unfinished feature from one they have not
   * found yet.
   */
  details?: string;
  /** App version the flag was introduced in — the clock for the graduation
   *  review (three releases without enough signal → explicit decision). */
  introducedIn: string;
  /**
   * ALWAYS `false`. Typed as the literal so the compiler refuses a flag that
   * ships on: this is what replaces the old channel-isolation guarantee
   * ("stable users never receive alpha builds") with "users never get
   * unfinished behaviour unless they opt in". `flags.test.ts` locks it too,
   * belt and braces, because the failure is silent and reaches everyone.
   */
  default: false;
}

/**
 * The live registry. Empty is a valid state — it means nothing experimental
 * is in flight, which is the goal between features rather than a gap.
 */
export const FLAGS = {
  /**
   * Performing a library migration into Notesage's own iCloud container.
   *
   * FOLLOWING a migration is not flagged and never was: a Mac that finds a
   * container marked `migratedFrom` uses it, because the alternative is
   * looking at a library somebody has already moved away from. What the flag
   * gates is this Mac deciding to MOVE everyone's files — an operation that
   * re-uploads the whole library and cannot be undone with a button.
   */
  "icloud-container-library": {
    stage: "experimental",
    summary: "Keep the synced library in Notesage's own iCloud folder",
    details:
      "Your synced notes currently live in a folder inside iCloud Drive. This " +
      "moves them into the folder iCloud gives Notesage itself, which the " +
      "iPhone app can open without you having to find and pick it. Nothing " +
      "moves until you say so: turn this on, then open Settings → Projects, " +
      "where the Library section explains what it found and offers the move.",
    introducedIn: "0.57.0",
    default: false,
  },
  /**
   * Knowledge: Inbox captures are read by a model and kept as topics and
   * claims, each claim tied to the passage it came from.
   *
   * Flagged because turning it on starts SENDING DOCUMENTS TO THE AI
   * CONNECTION without a prompt per document — that is the feature, and it is
   * also the thing nobody should discover by accident. Off, nothing is read
   * and the Knowledge row is not shown; what was already learned stays on
   * disk untouched.
   */
  knowledge: {
    stage: "experimental",
    summary: "Turn Inbox captures into knowledge",
    details:
      "New items in the Inbox are read by the AI connection you use for " +
      "Agent Tasks and kept as topics and claims, each linked to the exact " +
      "passage it came from. This sends the text of every processed document " +
      "to that connection, up to a daily limit you can change. Turn this on, " +
      "then open Knowledge in the sidebar to see progress and what it found.",
    introducedIn: "0.68.0",
    default: false,
  },
} as const satisfies Record<string, FlagSpec>;

export type FlagId = keyof typeof FLAGS;

/** Ids as an array, for the Labs panel and the graduation review. */
export function flagIds(): FlagId[] {
  return Object.keys(FLAGS) as FlagId[];
}

export function flagSpec(id: FlagId): FlagSpec {
  return FLAGS[id];
}

/**
 * Registry entries for iteration — the Labs panel's rows, and the audit that
 * locks defaults off.
 *
 * Typed as `[string, FlagSpec][]` rather than `[FlagId, …]` on purpose: with
 * an EMPTY registry `FlagId` is `never`, and every iteration over it would
 * fail to typecheck. An empty registry is a valid, desirable state — it means
 * nothing experimental is in flight — so iteration must survive it.
 */
export function flagEntries(): Array<[string, FlagSpec]> {
  return Object.entries(FLAGS as Record<string, FlagSpec>);
}

/** Is `id` still in the registry? Persisted state is filtered through this,
 *  so a removed flag cannot resurrect from an old settings blob. */
export function isKnownFlag(id: string): id is FlagId {
  return Object.prototype.hasOwnProperty.call(FLAGS, id);
}
