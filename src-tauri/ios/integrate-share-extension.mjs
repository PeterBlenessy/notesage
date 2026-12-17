#!/usr/bin/env node
/**
 * Wire the Share Extension into the generated iOS Xcode project.
 *
 * `tauri ios init` cannot create extension targets, and clicking one together in
 * the Xcode GUI is unrepeatable — the generated project (`src-tauri/gen/apple/`)
 * is gitignored, so any hand-made target dies with the checkout. This script is
 * the durable version of the README's "Still manual" section: run it after
 * `tauri ios init` (idempotent — safe to re-run any time) and the next build
 * produces the app with the Share Extension embedded.
 *
 * What it does:
 *   1. Adds a `NotesageShare` app-extension target to `gen/apple/project.yml`
 *      (sources from `src-tauri/ios/` + the plugin package's LibraryAccess.swift,
 *      bridging header to the Rust capture staticlib, a cargo build phase for
 *      the right target triple, App Group entitlements, activation rule for
 *      web URLs + text).
 *   2. Adds the App Group entitlement to the MAIN app's entitlements — the app
 *      writes the library mode (and, for a chosen folder, the security-scoped
 *      bookmark) into the shared `group.com.notesage.app` UserDefaults suite,
 *      which is what the extension resolves to write captures.
 *   3. Adds the iCloud Documents entitlements for container
 *      `iCloud.com.notesage.app` to BOTH targets, and the `NSUbiquitousContainers`
 *      declaration to the app's Info.plist — the library IS that container's
 *      `Documents/` folder (PRD 2026-09-05-icloud-container-library), and
 *      `url(forUbiquityContainerIdentifier:)` returns nil in any process that is
 *      not entitled for it, extension included.
 *   4. Registers the extension as a dependency of the app target (xcodegen
 *      embeds app-extension dependencies into PlugIns/ automatically).
 *   5. Re-runs `xcodegen generate`.
 *
 * Usage:  node src-tauri/ios/integrate-share-extension.mjs
 *
 * Node, with nothing to install beyond the repository's own `pnpm install`:
 * YAML is the `yaml` package the app already depends on, plists are read and
 * edited with macOS's own `plutil`, and the icon step decodes PNG with `zlib`.
 * This was a Python script needing PyYAML and (optionally, silently) Pillow;
 * a release that stopped on `ModuleNotFoundError: No module named 'yaml'` is
 * why it is not any more.
 */

import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";

import YAML from "yaml";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const GEN = join(REPO, "src-tauri/gen/apple");
const PROJECT_YML = join(GEN, "project.yml");
// Mirrors `BackgroundRefresh.identifier` in the plugin's Swift.
export const BG_REFRESH_IDENTIFIER = "com.notesage.app.inbox-refresh";
const SHARE_INFO_PLIST = join(GEN, "NotesageShare/Info.plist");
const APP_ENTITLEMENTS = join(GEN, "notesage_iOS/notesage_iOS.entitlements");
const SHARE_ENTITLEMENTS = join(GEN, "NotesageShare/NotesageShare.entitlements");

export const APP_GROUP = "group.com.notesage.app";

// The app's own iCloud container. Its `Documents/` folder is the Notesage
// library (PRD 2026-09-05-icloud-container-library, Decision 1). Mirrors
// `LibraryAccess.CONTAINER_ID` in the plugin's Swift.
export const ICLOUD_CONTAINER = "iCloud.com.notesage.app";
const TEAM_ID = "M39TDQ2D7L";

// The three iCloud Documents entitlement keys, identical on both targets.
// The extension needs them too: App Group alone does not make
// `url(forUbiquityContainerIdentifier:)` return anything in its process, and
// a share before the app has ever launched must still find `Inbox/`.
export const ICLOUD_ENTITLEMENTS = {
  "com.apple.developer.icloud-container-identifiers": [ICLOUD_CONTAINER],
  "com.apple.developer.icloud-services": ["CloudDocuments"],
  "com.apple.developer.ubiquity-container-identifiers": [ICLOUD_CONTAINER],
};

// What makes the container appear as "Notesage" under iCloud Drive in the
// Files app and in Finder. Apple latches these keys at the container's first
// use and only re-reads them with a HIGHER CFBundleVersion (PRD Decision 11)
// — `ios-testflight.sh` stamps a fresh build number every run, which covers
// it, but a local build that changes them needs its own bump.
const UBIQUITOUS_CONTAINERS = {
  [ICLOUD_CONTAINER]: {
    NSUbiquitousContainerIsDocumentScopePublic: true,
    NSUbiquitousContainerName: "Notesage",
    NSUbiquitousContainerSupportedFolderLevels: "Any",
  },
};

// Builds libnotesage_capture.a for the SDK being built. PLATFORM_NAME is
// iphoneos on device, iphonesimulator on sim; Notesage only ships arm64.
const CARGO_SCRIPT = `set -e
case "$PLATFORM_NAME" in
  iphoneos) TRIPLE=aarch64-apple-ios ;;
  *) TRIPLE=aarch64-apple-ios-sim ;;
esac
export PATH="$HOME/.cargo/bin:$PATH"
cargo build --release --target "$TRIPLE" --manifest-path "$SRCROOT/../../crates/notesage-capture/Cargo.toml"
`;

export const SHARE_TARGET = {
    "type": "app-extension",
    "platform": "iOS",
    "deploymentTarget": "16.0",
    "sources": [
        // Paths are relative to gen/apple (SRCROOT).
        {"path": "../../ios/ShareViewController.swift"},
        {"path": "../../ios/LibraryCapture.swift"},
        {"path": "../../ios/PageRenderer.swift"},
        {"path": "../../crates/tauri-plugin-notesage-ios/ios/Sources/LibraryAccess.swift"},
        // The Inbox's disk truth (badge count, seen set) — the extension
        // updates the badge after a capture with the same rule the app uses.
        {"path": "../../crates/tauri-plugin-notesage-ios/ios/Sources/InboxState.swift"},
        // Localizations (#653). The .lproj folders must land as RESOURCES of
        // the extension bundle — `buildPhase: resources` — or NSLocalizedString
        // falls back to the key at runtime. Also drives the "Languages" list
        // App Store Connect derives from the bundle.
        // Safari reads this at share time; it must be IN the bundle, so it is a
        // resource rather than a source. If it is missing, preprocessing simply
        // never runs and the extension silently falls back to fetching the URL
        // — the failure is invisible, which is why it is listed here rather
        // than left to be added by hand.
        {"path": "../../ios/share-preprocess.js", "buildPhase": "resources"},
        {"path": "../../ios/ShareResources/en.lproj", "buildPhase": "resources", "type": "folder"},
        {"path": "../../ios/ShareResources/sv.lproj", "buildPhase": "resources", "type": "folder"},
        // Privacy manifest (required since 2024-05-01). Per BUNDLE, not per
        // app: an .appex containing an executable that uses a required reason
        // API needs its own. It must land in the bundle named exactly
        // `PrivacyInfo.xcprivacy`, and Xcode copies resources without
        // renaming, which is why the app's and the extension's live in
        // separate directories rather than as two differently-named files.
        {"path": "../../ios/privacy/share/PrivacyInfo.xcprivacy", "buildPhase": "resources"},
    ],
    // NO "info" key on purpose.
    //
    // Declaring `info:` makes xcodegen SYNTHESISE the plist, which is why the
    // extension's activation rule used to live here as a dict in this script while
    // `src-tauri/ios/ShareExtension-Info.plist` sat beside it as a mirror that
    // was never built. Editing the mirror changed nothing and looked correct in
    // review — the failure mode that hides a fix in plain sight.
    //
    // Without the key, xcodegen leaves the plist alone and Xcode uses whatever
    // INFOPLIST_FILE points at (see `settings` below). `copyShareInfoPlist`
    // puts the tracked file there. One source of truth, and it is a plist.
    "entitlements": {
        // Mirrors src-tauri/ios/ShareExtension.entitlements (App Group + the
        // iCloud container the library lives in).
        "path": "NotesageShare/NotesageShare.entitlements",
        "properties": {
            "com.apple.security.application-groups": [APP_GROUP],
            ...ICLOUD_ENTITLEMENTS,
        },
    },
    "settings": {
        "base": {
            "PRODUCT_BUNDLE_IDENTIFIER": "com.notesage.app.ShareExtension",
            // The copy `copyShareInfoPlist` writes, NOT the tracked original:
            // release-time version stamping must land on a gitignored file.
            "INFOPLIST_FILE": "NotesageShare/Info.plist",
            "CODE_SIGN_STYLE": "Automatic",
            "DEVELOPMENT_TEAM": TEAM_ID,
            "SWIFT_OBJC_BRIDGING_HEADER": "$(SRCROOT)/../../ios/NotesageCapture.h",
            "LIBRARY_SEARCH_PATHS[sdk=iphoneos*]": "$(SRCROOT)/../../target/aarch64-apple-ios/release",
            "LIBRARY_SEARCH_PATHS[sdk=iphonesimulator*]": "$(SRCROOT)/../../target/aarch64-apple-ios-sim/release",
            "OTHER_LDFLAGS": "-lnotesage_capture",
            "ARCHS": ["arm64"],
        }
    },
    "preBuildScripts": [
        {
            "script": CARGO_SCRIPT,
            "name": "Build capture staticlib",
            "basedOnDependencyAnalysis": false,
        }
    ],
};

// The permission prompts the app target declares, with copy written for the
// phone rather than arriving by accident from the macOS-oriented
// src-tauri/Info.plist that Tauri merges. `ios-usage-descriptions.test.ts`
// holds each against its localized `InfoPlist.strings`.
export const USAGE_DESCRIPTIONS = {
  // The microphone (recordings PRD).
  NSMicrophoneUsageDescription:
    "Notesage records meetings and voice notes you start yourself. Recordings stay in your library.",
};

const APP_PRIVACY_MANIFEST = "../../ios/privacy/app/PrivacyInfo.xcprivacy";
const LICENCE_PATH = "../../../src/generated/third-party-licenses.json";

function fail(message) {
  console.error(message);
  process.exit(1);
}

/**
 * The iOS marketing version, from the config Tauri actually reads.
 *
 * `tauri.ios.conf.json` is the iOS version's own line (issue #721) — it moves
 * when iOS ships something, independently of the desktop. Everything that
 * needs the iOS version must read it from here, or drift back in.
 */
function iosMarketingVersion() {
  const conf = JSON.parse(readFileSync(join(REPO, "src-tauri/tauri.ios.conf.json"), "utf8"));
  if (!conf.version) fail("tauri.ios.conf.json has no `version` — cannot version the extension");
  return String(conf.version);
}

// --- YAML helpers -----------------------------------------------------------
//
// The file is edited as a DOCUMENT, not parsed to plain objects and dumped
// back: a plain round trip rewrites every scalar it passes through, and
// `deploymentTarget: 14.0` comes back as `14`. Nodes this script does not
// touch keep the text Tauri wrote.

/** The map at `key` of `map`, created (or replacing a non-map) if needed. */
function childMap(doc, map, key) {
  const existing = map.get(key, true);
  if (YAML.isMap(existing)) return existing;
  const created = doc.createNode({});
  map.set(key, created);
  return created;
}

/** The sequence at `key` of `map`, created (or replacing a non-seq) if needed. */
function childSeq(doc, map, key) {
  const existing = map.get(key, true);
  if (YAML.isSeq(existing)) return existing;
  const created = doc.createNode([]);
  map.set(key, created);
  return created;
}

const plain = (node) => (YAML.isNode(node) ? node.toJSON() : node);

function addOnce(doc, seq, value, same = (item) => item === value) {
  if (!seq.items.some((item) => same(plain(item)))) seq.add(doc.createNode(value));
}

const hasPath = (path) => (item) => typeof item === "object" && item !== null && item.path === path;

/**
 * `libapp.a` must not ship INSIDE the app bundle.
 *
 * Tauri's generated `project.yml` lists `Externals` as a source path of the
 * app target, which makes XcodeGen copy everything under it — including the
 * 1.4 GB Rust staticlib — into the bundle as a resource, ON TOP of linking
 * it properly via LIBRARY_SEARCH_PATHS. App Store validation rejects that
 * outright:
 *
 *     ERROR ITMS-90171: Invalid bundle structure. The
 *     "Notesage.app/libapp.a" binary file is not permitted.
 *
 * `buildPhase: none` keeps the folder visible in the project (and the
 * linker's search paths untouched) while adding it to no build phase.
 * Re-applied here because `tauri ios init` regenerates project.yml.
 */
function excludeStaticLibFromBundle(doc, targets) {
  for (const { value: target } of targets.items) {
    if (!YAML.isMap(target)) continue;
    const sources = target.get("sources", true);
    if (!YAML.isSeq(sources)) continue;
    sources.items.forEach((entry, i) => {
      if (YAML.isScalar(entry) && entry.value === "Externals") {
        sources.items[i] = doc.createNode({ path: "Externals", buildPhase: "none" });
      } else if (YAML.isMap(entry) && entry.get("path") === "Externals") {
        entry.set("buildPhase", "none");
      }
    });
  }
}

/**
 * Answer App Store validation's document-configuration question.
 *
 *     WARN ITMS-90737: Missing Document Configuration. By declaring the
 *     CFBundleDocumentTypes key ... set LSSupportsOpeningDocumentsInPlace.
 *
 * We declare document types (`.md` and friends) so Notesage appears in
 * "Open with". `false` is the truthful answer: the app reads and writes ONLY
 * inside the security-scoped library folder the user granted, so it cannot
 * edit a document sitting anywhere else in place. iOS therefore hands us a
 * COPY in our own container — which is the same shape the Share Extension's
 * capture already uses.
 *
 * A warning today, but Apple has a habit of promoting these to errors.
 */
function declareDocumentHandling(doc, targets) {
  for (const { value: target } of targets.items) {
    if (!YAML.isMap(target)) continue;
    const info = target.get("info", true);
    if (!YAML.isMap(info)) continue;
    if (!String(info.get("path") ?? "").includes("notesage_iOS/Info.plist")) continue;
    childMap(doc, info, "properties").set("LSSupportsOpeningDocumentsInPlace", false);
  }
}

/**
 * The whole edit to `project.yml`, as text in and text out so it can be run
 * against a fixture. Idempotent: patching its own output changes nothing.
 *
 * @param {string} text  the current `gen/apple/project.yml`
 * @param {{ marketingVersion: string, lprojs: string[] }} context
 *   the iOS marketing version, and the `.lproj` folder names under
 *   `src-tauri/ios/AppResources`
 */
export function patchProjectYml(text, { marketingVersion, lprojs }) {
  const doc = YAML.parseDocument(text);
  if (doc.errors.length > 0) throw doc.errors[0];
  if (!YAML.isMap(doc.contents)) throw new Error("project.yml is not a mapping");

  const targets = childMap(doc, doc.contents, "targets");
  targets.set("NotesageShare", doc.createNode(SHARE_TARGET)); // idempotent: full overwrite

  const app = targets.get("notesage_iOS", true);
  if (!YAML.isMap(app)) throw new Error("project.yml has no notesage_iOS target");
  addOnce(doc, childSeq(doc, app, "dependencies"), { target: "NotesageShare" }, (item) =>
    typeof item === "object" && item !== null && item.target === "NotesageShare",
  );

  // The app's own privacy manifest, re-applied here because `tauri ios init`
  // regenerates project.yml and would otherwise drop it. Without it App Store
  // Connect refuses the upload — but only at submission; before that Apple
  // merely emails an ITMS-91053 warning, so a missing manifest looks exactly
  // like a working one for as long as you only use TestFlight.
  const appSources = childSeq(doc, app, "sources");
  addOnce(
    doc,
    appSources,
    { path: APP_PRIVACY_MANIFEST, buildPhase: "resources" },
    (item) =>
      typeof item === "object" &&
      item !== null &&
      String(item.path ?? "").endsWith("privacy/app/PrivacyInfo.xcprivacy"),
  );

  // Localized usage descriptions (#990). The system permission alert takes
  // its body from the bundle, not from the app's own `t()` tables — iOS asks
  // before any JavaScript has run and knows nothing about them — so a Swedish
  // phone showed a Swedish title over an English explanation of why the app
  // wants the microphone. That is the sentence that decides whether someone
  // grants it.
  //
  // `type: folder` and `buildPhase: resources`, exactly as the extension's
  // .lproj folders are wired: the directories must land in the bundle intact
  // for iOS to resolve a localization, and it is also what makes the app
  // declare the languages App Store Connect lists.
  // The languages are whatever is on disk, NOT a list repeated here: a second
  // copy of the locale set drifts from `SUPPORTED_LOCALES` in
  // `src/lib/i18n.ts` the first time a third language is added, and the
  // symptom would be a bundle that declares fewer languages than the app
  // speaks — which also feeds App Store Connect's Languages list and the
  // `navigator.language` the WebView reads. `ios-usage-descriptions.test.ts`
  // asserts the directory covers every supported locale.
  for (const lproj of lprojs) {
    const path = `../../ios/AppResources/${lproj}`;
    addOnce(doc, appSources, { path, buildPhase: "resources", type: "folder" }, hasPath(path));
  }

  // The third-party licence notices (#949).
  //
  // Bundled as a resource because the screen that shows them is native
  // (`LicensesScreen.swift`) and reads it with `Bundle.main.url`. Pointed at
  // the generated file in `src/` rather than copied here: `pnpm
  // licenses:generate` already keeps that current and the release skill runs
  // it whenever dependencies move, so a copy would be a second thing to
  // forget. 1.8 MB, which is the cost of carrying notices verbatim — and a
  // summary is not the notice the licences ask for.
  addOnce(doc, appSources, { path: LICENCE_PATH, buildPhase: "resources" }, hasPath(LICENCE_PATH));

  // Xcode warns when an extension's CFBundleShortVersionString differs from
  // its containing app's, and App Store Connect rejects the pair outright.
  //
  // Take the version from `tauri.ios.conf.json`, NOT from this file's app
  // target. Tauri reads that config directly and writes the resulting version
  // into the app's generated Info.plist at BUILD time, without ever writing it
  // back here — so the app target below stays at whatever it was when the
  // project was first generated. Mirroring it produced an extension pinned to
  // a long-dead version (0.48.0 against an app at 0.50.1).
  //
  // The extension's plist is not declared here — it is the tracked file
  // copied by `copyShareInfoPlist`, which writes the versions in after
  // xcodegen has run. Only the APP target's properties are patched below.
  // Tauri overwrites the app's generated plist at build time anyway, but a
  // plain `xcodegen generate` + Xcode build does not go through Tauri —
  // leaving the app target stale there would just move the mismatch, with the
  // extension ahead of the app instead of behind it.
  const appInfo = childMap(doc, childMap(doc, app, "info"), "properties");
  appInfo.set("CFBundleShortVersionString", marketingVersion);
  // The build number is stamped onto the archive after it exists
  // (`scripts/ios-testflight.sh`), so the value here is a placeholder for
  // local builds only.

  // Export-compliance answer, baked in (TestFlight/App Store): Notesage
  // uses only standard HTTPS/TLS, which is exempt. Declaring it here stops
  // App Store Connect asking on EVERY upload and prevents a build sitting
  // in "Missing Compliance" limbo. Both targets get it — the extension is
  // a separate binary and is asked separately; its copy of this answer lives
  // in the tracked plist.
  if (!appInfo.has("ITSAppUsesNonExemptEncryption")) {
    appInfo.set("ITSAppUsesNonExemptEncryption", false);
  }

  for (const [key, description] of Object.entries(USAGE_DESCRIPTIONS)) {
    appInfo.set(key, description);
  }

  // Background audio (#833) — WITHOUT this the read-aloud player is silently
  // broken in exactly the case it exists for.
  //
  // `AVAudioSession(.playback)` alone is not enough: with no `audio` entry in
  // UIBackgroundModes, iOS gives a backgrounded app the ordinary ~30 s grace
  // period and then SUSPENDS it, so playback dies shortly after the screen
  // locks. The category and the background mode are two halves of one thing.
  //
  // Declared here rather than in `src-tauri/Info.plist` because that file is
  // merged for macOS; the iOS app's plist is the one xcodegen writes from
  // this target's properties.
  //
  // `audio` covers playback (read-aloud) AND an in-progress recording:
  // `.playAndRecord` with this mode is what keeps the recorder alive with
  // the screen locked.
  const modes = childSeq(doc, appInfo, "UIBackgroundModes");
  addOnce(doc, modes, "audio");
  // Background App Refresh (notifications PRD): the refresh task must be
  // both a permitted identifier and a declared background mode, or iOS
  // silently never schedules it — there is no runtime error to see.
  addOnce(doc, modes, "fetch");
  addOnce(doc, childSeq(doc, appInfo, "BGTaskSchedulerPermittedIdentifiers"), BG_REFRESH_IDENTIFIER);
  // The library is the app's own iCloud container; this is what shows it as
  // "Notesage" under iCloud Drive in Files. Same seam as
  // LSSupportsOpeningDocumentsInPlace: the app's Info.plist is written from
  // these properties, never edited by hand in gen/.
  appInfo.set("NSUbiquitousContainers", doc.createNode(UBIQUITOUS_CONTAINERS));

  // The App Group MUST go through the yml's entitlements `properties`, not a
  // direct plist edit: xcodegen REGENERATES the entitlements file on every
  // `xcodegen generate` (empty when no properties are declared), so a plist
  // patched beforehand is silently clobbered back to `{}` — the app then
  // ships unentitled and the extension can't see the shared bookmark.
  if (!YAML.isMap(app.get("entitlements", true))) {
    app.set("entitlements", doc.createNode({ path: "notesage_iOS/notesage_iOS.entitlements" }));
  }
  const props = childMap(doc, app.get("entitlements", true), "properties");
  addOnce(doc, childSeq(doc, props, "com.apple.security.application-groups"), APP_GROUP);
  // The iCloud container, through the same seam and for the same reason. A
  // build without these installs and launches — and then cannot see its
  // library, which reads as a bug in the app rather than in provisioning.
  for (const [key, value] of Object.entries(ICLOUD_ENTITLEMENTS)) {
    props.set(key, doc.createNode([...value]));
  }

  excludeStaticLibFromBundle(doc, targets);
  declareDocumentHandling(doc, targets);
  // `lineWidth: 0` — never fold: the build script and the usage description
  // are long single lines and must stay that way.
  return doc.toString({ lineWidth: 0 });
}

function patchProjectYmlOnDisk() {
  const appResources = join(REPO, "src-tauri/ios/AppResources");
  const lprojs = readdirSync(appResources)
    .filter((name) => name.endsWith(".lproj"))
    .sort();
  if (lprojs.length === 0) {
    // Silent would mean a bundle with no localized permission prompts and a
    // green build — the failure mode this file exists to prevent elsewhere.
    // The extension's .lproj are hardcoded paths that xcodegen would fail
    // on; deriving these from disk buys flexibility and owes a check.
    fail(`no .lproj under ${appResources} — iOS permission prompts would ship English-only`);
  }
  // Missing the licence catalogue is a shipped app that does not carry the
  // notices it is obliged to, so this exits rather than warning.
  const licences = join(REPO, "src/generated/third-party-licenses.json");
  if (!existsSync(licences) || !statSync(licences).isFile()) {
    fail(
      `no licence catalogue at ${licences} — run \`pnpm licenses:generate\`; ` +
        "the iOS build would ship without the notices it is required to carry",
    );
  }
  const patched = patchProjectYml(readFileSync(PROJECT_YML, "utf8"), {
    marketingVersion: iosMarketingVersion(),
    lprojs,
  });
  writeFileSync(PROJECT_YML, patched);
  console.log(`patched ${relative(REPO, PROJECT_YML)}`);
}

// --- App icons --------------------------------------------------------------

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** Composite one 8-bit sample on white: c·a + 255·(1 − a), rounded. */
function onWhite(sample, alpha) {
  return Math.round((sample * alpha + 255 * (255 - alpha)) / 255);
}

/**
 * @param {Buffer} png
 * @returns {{ type: string, data: Buffer }[]}
 */
function pngChunks(png) {
  const chunks = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    chunks.push({ type: png.toString("latin1", at + 4, at + 8), data: png.subarray(at + 8, at + 8 + length) });
    at += 12 + length;
  }
  return chunks;
}

/**
 * Flatten one PNG onto white and drop its transparency.
 *
 * Returns the new file, `null` when the image has no transparency to drop
 * (already flat — the idempotent case), and throws on a PNG this does not
 * decode. Anything it cannot handle is a loud error rather than a skipped
 * icon, because a skipped icon is an upload App Store Connect rejects.
 *
 * What is handled is what turns up in `AppIcon.appiconset`:
 *
 * - 8-bit RGBA, which is what `tauri icon` writes — and 8-bit grey + alpha;
 * - palette images, which are what a fresh `tauri ios init` writes for its
 *   placeholder icons (CI builds from those). Their transparency is a table
 *   beside the palette, so the palette is flattened and the pixels are left
 *   exactly as they are;
 * - anything with no transparency at all, at any depth, which is left alone.
 *
 * @param {Buffer} png
 * @returns {Buffer | null}
 */
export function flattenPngAlpha(png) {
  if (!png.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error("not a PNG");
  const chunks = pngChunks(png);
  const header = chunks.find((c) => c.type === "IHDR")?.data;
  if (!header) throw new Error("PNG has no IHDR");
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const [bitDepth, colourType, , , interlace] = header.subarray(8);
  const transparency = chunks.find((c) => c.type === "tRNS")?.data;

  const hasAlphaChannel = colourType === 4 || colourType === 6;
  if (!hasAlphaChannel && !transparency) return null; // grey, RGB or palette, already opaque

  if (colourType === 3) {
    const palette = chunks.find((c) => c.type === "PLTE")?.data;
    if (!palette) throw new Error("palette PNG has no PLTE");
    const flat = Buffer.from(palette);
    for (let entry = 0; entry < transparency.length && entry * 3 + 2 < flat.length; entry++) {
      for (let c = 0; c < 3; c++) flat[entry * 3 + c] = onWhite(flat[entry * 3 + c], transparency[entry]);
    }
    return Buffer.concat([
      PNG_SIGNATURE,
      ...chunks
        .filter((c) => c.type !== "tRNS")
        .map((c) => pngChunk(c.type, c.type === "PLTE" ? flat : c.data)),
    ]);
  }

  if (!hasAlphaChannel || bitDepth !== 8 || interlace !== 0) {
    throw new Error(
      `unsupported PNG (colour type ${colourType}, ${bitDepth}-bit, interlace ${interlace}) — expected 8-bit RGBA, 8-bit grey with alpha, or a palette`,
    );
  }

  const channels = colourType === 6 ? 4 : 2; // samples per pixel, alpha last
  const raw = inflateSync(Buffer.concat(chunks.filter((c) => c.type === "IDAT").map((c) => c.data)));
  const stride = width * channels;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = y * (stride + 1) + 1;
    const out = y * stride;
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? pixels[out + x - channels] : 0;
      const up = y > 0 ? pixels[out + x - stride] : 0;
      const upLeft = x >= channels && y > 0 ? pixels[out + x - stride - channels] : 0;
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        predicted = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      } else if (filter !== 0) throw new Error(`unknown PNG filter ${filter}`);
      pixels[out + x] = (raw[line + x] + predicted) & 0xff;
    }
  }

  // Unfiltered rows (type 0) — the file is a few KB larger than it could be
  // and nobody will notice.
  const colours = channels - 1;
  const flat = Buffer.alloc((width * colours + 1) * height);
  for (let y = 0; y < height; y++) {
    let to = y * (width * colours + 1) + 1;
    for (let x = 0; x < width; x++) {
      const from = y * stride + x * channels;
      const alpha = pixels[from + colours];
      for (let c = 0; c < colours; c++) flat[to++] = onWhite(pixels[from + c], alpha);
    }
  }
  const ihdr = Buffer.from(header);
  ihdr[9] = colourType === 6 ? 2 : 0; // the same colours, without the alpha channel
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    // Ancillary chunks that survive the change of colour type.
    ...chunks.filter((c) => ["pHYs", "gAMA", "sRGB", "cHRM"].includes(c.type)).map((c) => pngChunk(c.type, c.data)),
    pngChunk("IDAT", deflateSync(flat, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * App Store Connect rejects an app icon that merely HAS an alpha channel
 * ("Invalid large app icon… can't contain an alpha channel"), even when the
 * alpha is fully opaque — which is exactly what `tauri icon` emits. Flatten
 * every generated icon onto white; the pixels are unchanged (verified fully
 * opaque), only the channel goes away. Idempotent, and re-run automatically
 * here so a future `tauri ios init` / icon regeneration can't silently
 * reintroduce the rejection.
 */
function stripIconAlpha() {
  const icons = join(GEN, "Assets.xcassets/AppIcon.appiconset");
  if (!existsSync(icons)) return;
  let stripped = 0;
  for (const name of readdirSync(icons).sort()) {
    if (!name.endsWith(".png")) continue;
    const path = join(icons, name);
    let flat;
    try {
      flat = flattenPngAlpha(readFileSync(path));
    } catch (error) {
      fail(`${relative(REPO, path)}: ${error.message}`);
    }
    if (!flat) continue;
    writeFileSync(path, flat);
    stripped += 1;
  }
  if (stripped) console.log(`stripped alpha from ${stripped} app icons (App Store requirement)`);
}

/**
 * `tauri ios init` regenerates `LaunchScreen.storyboard` and the asset
 * catalog from its own templates, which would drop the launch logo (#675).
 * Keep the canonical copies under `src-tauri/ios/LaunchAssets/` and re-apply
 * them here on every integration. The storyboard's icon must stay identical
 * in size and position to the plugin's launch cover — the two are one
 * continuous image across the launch-screen → webview handoff.
 */
function syncLaunchAssets() {
  const source = join(REPO, "src-tauri/ios/LaunchAssets");
  if (!existsSync(source)) return;
  copyFileSync(join(source, "LaunchScreen.storyboard"), join(GEN, "LaunchScreen.storyboard"));
  const imageset = join(GEN, "Assets.xcassets/LaunchLogo.imageset");
  rmSync(imageset, { recursive: true, force: true });
  cpSync(join(source, "LaunchLogo.imageset"), imageset, { recursive: true });
  console.log("synced launch screen + LaunchLogo imageset");
}

// --- Plists -----------------------------------------------------------------
//
// `plutil` rather than a plist parser: it ships with macOS, which is the only
// place this script can do its job anyway (xcodegen, Xcode), and it is the
// tool Apple's own formats are defined by.

function readPlist(path) {
  return JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", path], { encoding: "utf8" }));
}

/**
 * Install the tracked Info.plist as the extension's, versions filled in.
 *
 * Copied rather than referenced by INFOPLIST_FILE: `ios-testflight.sh` stamps
 * the build number into the extension's plist at release time, and it
 * promises to rewrite only gitignored files under `gen/`. Pointing Xcode at
 * the tracked original would make that promise false.
 *
 * Run AFTER `xcodegen generate`: xcodegen creates the target directory, and
 * with no `info:` key it leaves the file itself alone.
 */
function copyShareInfoPlist() {
  const marketing = iosMarketingVersion();
  mkdirSync(dirname(SHARE_INFO_PLIST), { recursive: true });
  copyFileSync(join(REPO, "src-tauri/ios/ShareExtension-Info.plist"), SHARE_INFO_PLIST);
  // Versions are deliberately absent from the tracked file so the pair cannot
  // drift from the app. App Store Connect rejects a mismatched pair.
  //
  // CFBundleVersion is a placeholder for local builds: the real build number
  // is stamped onto the ARCHIVE by `ios-testflight.sh`, after it exists.
  //
  // Deliberately NOT mirrored from project.yml's app target, which is stale by
  // construction — Tauri writes the app's version at build time and never
  // writes it back, so that value was 0.50.0.1 against an app at 0.53.0.
  for (const key of ["CFBundleShortVersionString", "CFBundleVersion"]) {
    execFileSync("plutil", ["-replace", key, "-string", marketing, SHARE_INFO_PLIST]);
  }
  console.log(`installed ${relative(REPO, SHARE_INFO_PLIST)} from the tracked plist`);
}

function check(condition, message) {
  if (!condition) fail(`integrate-share-extension: ${message}`);
}

function main() {
  if (!existsSync(PROJECT_YML)) fail("gen/apple/project.yml not found — run `tauri ios init` first");
  patchProjectYmlOnDisk();
  stripIconAlpha();
  syncLaunchAssets();
  execFileSync("xcodegen", ["generate"], { cwd: GEN, stdio: "inherit" });
  copyShareInfoPlist();

  const appEntitlements = readPlist(APP_ENTITLEMENTS);
  check(
    (appEntitlements["com.apple.security.application-groups"] ?? []).includes(APP_GROUP),
    "app entitlements missing the App Group after generation",
  );
  // Both generated entitlements files must carry the container: the app
  // creates the library there and the extension resolves it independently.
  // `ios-testflight.sh` re-checks the same thing on the signed .ipa, but a
  // failure here is a build earlier and a lot cheaper.
  for (const [label, path] of [
    ["app", APP_ENTITLEMENTS],
    ["extension", SHARE_ENTITLEMENTS],
  ]) {
    const generated = readPlist(path);
    for (const [key, expected] of Object.entries(ICLOUD_ENTITLEMENTS)) {
      check(
        JSON.stringify(generated[key]) === JSON.stringify(expected),
        `${label} entitlements missing ${key} after generation ` +
          `(${relative(REPO, path)}): got ${JSON.stringify(generated[key])}`,
      );
    }
  }
  // The app's Info.plist is written at BUILD time by Tauri from project.yml's
  // `info.properties`, so assert on the yml: an absent key fails silently at
  // runtime (no refresh ever runs). Check the built .app with
  // `plutil -p Notesage.app/Info.plist` when verifying on a device.
  const appProps = YAML.parse(readFileSync(PROJECT_YML, "utf8")).targets.notesage_iOS.info.properties;
  check((appProps.UIBackgroundModes ?? []).includes("fetch"), "UIBackgroundModes lacks fetch");
  check(
    (appProps.BGTaskSchedulerPermittedIdentifiers ?? []).includes(BG_REFRESH_IDENTIFIER),
    "BGTaskSchedulerPermittedIdentifiers lacks the refresh task",
  );
  console.log("xcodegen regenerated the project — NotesageShare is wired");
}

// Run only as a script: the tests import the constants and the pure functions.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
