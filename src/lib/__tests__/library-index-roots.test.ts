import { describe, it, expect } from "vitest";
import { libraryIndexRoots } from "../library-index-roots";

const HOME = "/Users/w";
const CONTAINER = `${HOME}/Library/Mobile Documents/iCloud~com~notesage~app/Documents`;
const CLOUD_DOCS = `${HOME}/Library/Mobile Documents/com~apple~CloudDocs/Notesage`;

describe("libraryIndexRoots", () => {
  it("is the notes root alone when nothing is synced", () => {
    expect(
      libraryIndexRoots({ notesRootPath: "~/Notesage", icloudNotesagePath: null, homeDir: HOME }),
    ).toEqual([`${HOME}/Notesage`]);
  });

  it("puts the iCloud library first, in either of its two locations, and keeps the notes root", () => {
    for (const cloud of [CONTAINER, CLOUD_DOCS]) {
      expect(
        libraryIndexRoots({ notesRootPath: `${HOME}/Notesage`, icloudNotesagePath: cloud, homeDir: HOME }),
      ).toEqual([cloud, `${HOME}/Notesage`]);
    }
  });

  it("reports a custom notes root as it is", () => {
    expect(
      libraryIndexRoots({ notesRootPath: "/Volumes/Work/Notes/", icloudNotesagePath: null, homeDir: HOME }),
    ).toEqual(["/Volumes/Work/Notes"]);
  });

  it("reports one root when the notes root is the synced library", () => {
    expect(
      libraryIndexRoots({ notesRootPath: `${CLOUD_DOCS}/`, icloudNotesagePath: CLOUD_DOCS, homeDir: HOME }),
    ).toEqual([CLOUD_DOCS]);
  });

  it("leaves out a root it cannot make absolute, so the backend falls back to its default", () => {
    // The home directory is not known yet, or the setting is empty.
    expect(
      libraryIndexRoots({ notesRootPath: "~/Notesage", icloudNotesagePath: null, homeDir: null }),
    ).toEqual([]);
    expect(libraryIndexRoots({ notesRootPath: "", icloudNotesagePath: null, homeDir: HOME })).toEqual([]);
    expect(
      libraryIndexRoots({ notesRootPath: "Notesage", icloudNotesagePath: CONTAINER, homeDir: HOME }),
    ).toEqual([CONTAINER]);
  });
});
