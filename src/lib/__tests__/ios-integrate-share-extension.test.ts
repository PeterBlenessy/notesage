// @vitest-environment node
/**
 * The script that wires the Share Extension into the generated Xcode project
 * (`src-tauri/ios/integrate-share-extension.mjs`).
 *
 * It only does its whole job on a Mac with xcodegen, in the release script and
 * in CI's simulator build. What can be held here is the part that decides what
 * ships: the edit to `project.yml`, and the icon flattening App Store Connect
 * insists on.
 */
import { describe, expect, it } from "vitest";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import YAML from "yaml";
import {
  APP_GROUP,
  BG_REFRESH_IDENTIFIER,
  ICLOUD_ENTITLEMENTS,
  USAGE_DESCRIPTIONS,
  flattenPngAlpha,
  patchProjectYml,
} from "../../../src-tauri/ios/integrate-share-extension.mjs";

/** The shape `tauri ios init` writes, cut down to what the script reads. */
const GENERATED = `name: notesage
options:
  deploymentTarget:
    iOS: 14.0
targets:
  notesage_iOS:
    type: application
    platform: iOS
    sources:
      - path: Sources
      - path: Externals
      - path: notesage_iOS
    info:
      path: notesage_iOS/Info.plist
      properties:
        LSRequiresIPhoneOS: true
        CFBundleShortVersionString: 0.48.0
        CFBundleVersion: "0.48.0"
    entitlements:
      path: notesage_iOS/notesage_iOS.entitlements
    dependencies:
      - framework: libapp.a
        embed: false
`;

const CONTEXT = { marketingVersion: "0.55.0", lprojs: ["en.lproj", "sv.lproj"] };

interface Source {
  path: string;
  buildPhase?: string;
  type?: string;
}

function patched(text = GENERATED) {
  const yml = patchProjectYml(text, CONTEXT);
  return { yml, app: YAML.parse(yml).targets.notesage_iOS, targets: YAML.parse(yml).targets };
}

describe("patchProjectYml", () => {
  it("adds the extension target and embeds it in the app", () => {
    const { app, targets } = patched();
    expect(targets.NotesageShare.type).toBe("app-extension");
    expect(app.dependencies).toContainEqual({ target: "NotesageShare" });
    // What was there stays.
    expect(app.dependencies).toContainEqual({ framework: "libapp.a", embed: false });
  });

  it("changes nothing when run on its own output", () => {
    const { yml } = patched();
    expect(patchProjectYml(yml, CONTEXT)).toBe(yml);
  });

  it("leaves values it does not own exactly as written", () => {
    // A parse-and-dump round trip turns `14.0` into `14`.
    const { yml } = patched();
    expect(yml).toContain("iOS: 14.0");
    expect(yml).toContain('CFBundleVersion: "0.48.0"');
  });

  it("takes the app's version from the iOS config, not from the stale project", () => {
    expect(patched().app.info.properties.CFBundleShortVersionString).toBe("0.55.0");
  });

  it("keeps a version that looks like a number a string", () => {
    const yml = patchProjectYml(GENERATED, { ...CONTEXT, marketingVersion: "1.0" });
    expect(YAML.parse(yml).targets.notesage_iOS.info.properties.CFBundleShortVersionString).toBe("1.0");
  });

  it("keeps the Rust static library out of the app bundle", () => {
    const sources: Source[] = patched().app.sources;
    expect(sources).toContainEqual({ path: "Externals", buildPhase: "none" });
  });

  it("bundles the privacy manifest, the licence notices and every language", () => {
    const sources: Source[] = patched().app.sources;
    const paths = sources.map((source) => source.path);
    expect(paths).toContain("../../ios/privacy/app/PrivacyInfo.xcprivacy");
    expect(paths).toContain("../../../src/generated/third-party-licenses.json");
    for (const lproj of CONTEXT.lprojs) {
      expect(sources).toContainEqual({
        path: `../../ios/AppResources/${lproj}`,
        buildPhase: "resources",
        type: "folder",
      });
    }
  });

  it("declares what the app needs to run in the background and reach its library", () => {
    const { app } = patched();
    const properties = app.info.properties;
    expect(properties.UIBackgroundModes).toEqual(["audio", "fetch"]);
    expect(properties.BGTaskSchedulerPermittedIdentifiers).toEqual([BG_REFRESH_IDENTIFIER]);
    expect(properties.ITSAppUsesNonExemptEncryption).toBe(false);
    expect(properties.LSSupportsOpeningDocumentsInPlace).toBe(false);
    expect(properties.NSUbiquitousContainers).toHaveProperty("iCloud.com.notesage.app");
    for (const [key, text] of Object.entries(USAGE_DESCRIPTIONS)) {
      expect(properties[key]).toBe(text);
    }
    expect(app.entitlements.path).toBe("notesage_iOS/notesage_iOS.entitlements");
    expect(app.entitlements.properties).toEqual({
      "com.apple.security.application-groups": [APP_GROUP],
      ...ICLOUD_ENTITLEMENTS,
    });
  });

  it("respects an export-compliance answer already given", () => {
    const answered = GENERATED.replace(
      "        LSRequiresIPhoneOS: true\n",
      "        LSRequiresIPhoneOS: true\n        ITSAppUsesNonExemptEncryption: true\n",
    );
    expect(patched(answered).app.info.properties.ITSAppUsesNonExemptEncryption).toBe(true);
  });

  it("never folds the extension's build script", () => {
    const script: string = patched().targets.NotesageShare.preBuildScripts[0].script;
    expect(script).toContain('cargo build --release --target "$TRIPLE" --manifest-path');
    expect(script.endsWith("\n")).toBe(true);
  });

  it("refuses a project with no app target", () => {
    expect(() => patchProjectYml("name: x\ntargets: {}\n", CONTEXT)).toThrow(/notesage_iOS/);
  });
});

// --- a PNG, by hand -----------------------------------------------------------

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  data.copy(out, 8);
  // The decoder under test does not verify CRCs; the encoder's are checked by
  // Pillow in the port's differential run, so zeros do here.
  return out;
}

/** A PNG of `width`×`height`; `rows` are already-filtered scanlines.
 *  `extra` chunks go between the header and the pixels, where PLTE and tRNS
 *  belong. */
function png(
  width: number,
  height: number,
  colourType: number,
  rows: number[][],
  { bitDepth = 8, extra = [] }: { bitDepth?: number; extra?: Buffer[] } = {},
): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = bitDepth;
  header[9] = colourType;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    ...extra,
    chunk("IDAT", deflateSync(Buffer.from(rows.flat()))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** The data of every chunk of `type`, in file order. */
function chunksOf(file: Buffer, type: string): Buffer[] {
  const found: Buffer[] = [];
  for (let at = 8; at < file.length; ) {
    const length = file.readUInt32BE(at);
    if (file.toString("latin1", at + 4, at + 8) === type) found.push(file.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  return found;
}

/** Colour type and raw (still filtered) scanline bytes of a PNG. */
function decode(file: Buffer): { colourType: number; data: number[] } {
  let colourType = -1;
  const idat: Buffer[] = [];
  for (let at = 8; at < file.length; ) {
    const length = file.readUInt32BE(at);
    const type = file.toString("latin1", at + 4, at + 8);
    if (type === "IHDR") colourType = file[at + 8 + 9];
    if (type === "IDAT") idat.push(file.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  return { colourType, data: [...inflateSync(Buffer.concat(idat))] };
}

describe("flattenPngAlpha", () => {
  it("drops the alpha channel and composites on white", () => {
    // 2×2. Row 1 unfiltered: opaque red, transparent black.
    // Row 2 filter "Up": same as above, then +0,+0,+255 on the second pixel's
    // blue and alpha 0 → 128 (half-transparent blue).
    const flat = flattenPngAlpha(
      png(2, 2, 6, [
        [0, 255, 0, 0, 255, 0, 0, 0, 0],
        [2, 0, 0, 0, 0, 0, 0, 255, 128],
      ]),
    );
    expect(flat).not.toBeNull();
    const { colourType, data } = decode(flat as Buffer);
    expect(colourType).toBe(2);
    expect(data).toEqual([
      0, 255, 0, 0, 255, 255, 255, // red stays; transparent becomes white
      0, 255, 0, 0, 127, 127, 255, // half blue over white
    ]);
  });

  it("undoes the Sub, Average and Paeth filters", () => {
    // 2×3, every pixel opaque, each row a different filter.
    const flat = flattenPngAlpha(
      png(2, 3, 6, [
        [1, 10, 20, 30, 255, 5, 5, 5, 0], // Sub: second pixel = first + 5
        [3, 5, 10, 15, 128, 1, 1, 1, 0], // Average
        [4, 1, 1, 1, 0, 2, 2, 2, 0], // Paeth
      ]),
    );
    const { data } = decode(flat as Buffer);
    expect(data).toEqual([
      0, 10, 20, 30, 15, 25, 35,
      0, 10, 20, 30, 13, 23, 33,
      0, 11, 21, 31, 15, 25, 35,
    ]);
  });

  it("returns null for an image that is already flat", () => {
    expect(flattenPngAlpha(png(1, 1, 2, [[0, 1, 2, 3]]))).toBeNull();
  });

  it("is idempotent", () => {
    const once = flattenPngAlpha(png(1, 1, 6, [[0, 9, 9, 9, 255]])) as Buffer;
    expect(flattenPngAlpha(once)).toBeNull();
  });

  it("flattens a palette image by its palette and leaves the pixels alone", () => {
    // What a fresh `tauri ios init` writes for its placeholder icons, and so
    // what CI builds from. Three colours; the first two have an entry in the
    // transparency table, the third is opaque by omission.
    const palette = chunk("PLTE", Buffer.from([255, 0, 0, 0, 0, 255, 10, 20, 30]));
    const transparency = chunk("tRNS", Buffer.from([0, 128]));
    const rows = [[0, 0, 1, 2]];
    const flat = flattenPngAlpha(png(3, 1, 3, rows, { extra: [palette, transparency] })) as Buffer;

    expect(chunksOf(flat, "tRNS")).toEqual([]);
    expect([...chunksOf(flat, "PLTE")[0]]).toEqual([
      255, 255, 255, // fully transparent red becomes white
      127, 127, 255, // half blue over white
      10, 20, 30, // untouched
    ]);
    const { colourType, data } = decode(flat);
    expect(colourType).toBe(3);
    expect(data).toEqual(rows.flat());
    expect(flattenPngAlpha(flat)).toBeNull();
  });

  it("leaves an opaque palette or greyscale image alone, whatever its depth", () => {
    const palette = chunk("PLTE", Buffer.from([255, 0, 0]));
    expect(flattenPngAlpha(png(1, 1, 3, [[0, 0]], { extra: [palette] }))).toBeNull();
    expect(flattenPngAlpha(png(8, 1, 3, [[0, 0]], { bitDepth: 1, extra: [palette] }))).toBeNull();
    expect(flattenPngAlpha(png(1, 1, 0, [[0, 0, 7]], { bitDepth: 16 }))).toBeNull();
  });

  it("drops the alpha channel of a grey image", () => {
    // 2×1, filter Sub: black opaque, then +200 grey and −127 alpha (128).
    const flat = flattenPngAlpha(png(2, 1, 4, [[1, 0, 255, 200, 129]])) as Buffer;
    const { colourType, data } = decode(flat);
    expect(colourType).toBe(0);
    expect(data).toEqual([0, 0, 227]); // 200 at half alpha over white
    expect(flattenPngAlpha(flat)).toBeNull();
  });

  it("writes chunks whose checksums a strict reader accepts", () => {
    const palette = chunk("PLTE", Buffer.from([255, 0, 0]));
    const flat = flattenPngAlpha(png(1, 1, 3, [[0, 0]], { extra: [palette, chunk("tRNS", Buffer.from([0]))] })) as Buffer;
    for (let at = 8; at < flat.length; ) {
      const length = flat.readUInt32BE(at);
      expect(crc32(flat.subarray(at + 4, at + 8 + length))).toBe(flat.readUInt32BE(at + 8 + length));
      at += 12 + length;
    }
  });

  it("fails loudly on a PNG it cannot decode rather than skipping the icon", () => {
    expect(() => flattenPngAlpha(png(1, 1, 6, [[0, 0, 0, 0, 0, 0, 0, 0, 0]], { bitDepth: 16 }))).toThrow(
      /unsupported PNG/,
    );
    expect(() => flattenPngAlpha(png(1, 1, 3, [[0, 0]], { extra: [chunk("tRNS", Buffer.from([0]))] }))).toThrow(
      /no PLTE/,
    );
    expect(() => flattenPngAlpha(Buffer.from("not a png"))).toThrow(/not a PNG/);
  });
});
