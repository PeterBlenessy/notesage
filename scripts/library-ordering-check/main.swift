//
//  Exercise the folder ordering: the sort, and the five grouping modes.
//
//  This is the first piece of the native browsing surface, and it is the piece
//  most worth testing without a device: an ordering is wrong in ways a
//  screenshot does not show. A folder that shuffles between two identical
//  reads, a pinned folder that does not appear under Pinned, a month bucket in
//  the wrong place — all of those look like a working screen.
//
//  There is no XCTest target in this repo and adding one would mean a second
//  build system in CI, so this follows `check-inbox-state.sh` and
//  `check-chrome-column.sh`: compile the real source, assert against it, exit
//  non-zero on a failure. `LibraryOrdering.swift` imports Foundation and
//  nothing else precisely so this can run on macOS.
//
//  The cases come from the behaviour `LibraryBrowser.tsx` had, including the
//  two that its comments record as having been wrong once.
//
//  Named main.swift because Swift allows top-level code in that file only.
//

import Foundation

var failures = 0

func check(_ name: String, _ actual: some Equatable, _ expected: some Equatable) {
    let ok = "\(actual)" == "\(expected)"
    print("\(ok ? "ok  " : "FAIL") \(name)\(ok ? "" : "  — got \(actual), want \(expected)")")
    if !ok { failures += 1 }
}

let DAY: Double = 86_400
/// A fixed "now" so the date buckets are testable without waiting for tomorrow.
let NOW: Double = 1_757_500_000  // 2026-09-10-ish

func file(_ name: String, _ path: String? = nil, age days: Double = 0) -> LibraryEntry {
    LibraryEntry(name: name, path: path ?? name, isDirectory: false, modified: NOW - days * DAY)
}
func dir(_ name: String, _ path: String? = nil) -> LibraryEntry {
    LibraryEntry(name: name, path: path ?? name, isDirectory: true, modified: NOW)
}

func names(_ sections: [LibrarySection]) -> [String] { sections.flatMap { $0.items.map(\.name) } }
func keys(_ sections: [LibrarySection]) -> [String] { sections.map(\.key) }

// A month title the assertions can predict, standing in for the screen's
// locale-aware one.
let monthTitle: (Double) -> String = { ts in
    let c = Calendar(identifier: .gregorian).dateComponents(
        [.year, .month], from: Date(timeIntervalSince1970: ts))
    return String(format: "%04d-%02d", c.year ?? 0, c.month ?? 0)
}

// MARK: - Sorting

let mixed = [file("beta.md"), dir("Zeta"), file("Alpha.md"), dir("apple")]

check(
    "by name: folders first, then case-insensitive",
    sortLibraryEntries(mixed, by: .name).map(\.name),
    ["apple", "Zeta", "Alpha.md", "beta.md"]
)

check(
    "by modified: newest first, folders NOT hoisted",
    sortLibraryEntries(
        [file("old.md", age: 10), dir("Folder"), file("new.md", age: 1)], by: .modified
    ).map(\.name),
    ["Folder", "new.md", "old.md"]
)

// A folder that reshuffles between two identical reads reads as a bug, and
// `sorted(by:)` is not stable — so ties fall back to the path.
let ties = [file("same.md", "b/same.md", age: 3), file("same.md", "a/same.md", age: 3)]
check(
    "ties break on path, so the order is stable",
    sortLibraryEntries(ties, by: .modified).map(\.path),
    ["a/same.md", "b/same.md"]
)
check(
    "…and by name too",
    sortLibraryEntries(ties, by: .name).map(\.path),
    ["a/same.md", "b/same.md"]
)

// MARK: - Grouping: none

check(
    "none: one untitled section holding everything",
    keys(groupLibraryEntries(mixed, context: .init(group: .none, now: NOW), monthTitle: monthTitle)),
    ["all"]
)
check(
    "none: no title",
    groupLibraryEntries(mixed, context: .init(group: .none, now: NOW), monthTitle: monthTitle)[0]
        .titleKey ?? "nil",
    "nil"
)

// MARK: - Grouping: pinned

// The one recorded regression: pinning a FOLDER wrote to pins.json and then
// changed nothing on screen, because folders were hoisted out before this ran.
let pinnedCtx = LibraryOrderingContext(group: .pinned, pinned: ["apple", "beta.md"], now: NOW)
let pinnedSections = groupLibraryEntries(mixed, context: pinnedCtx, monthTitle: monthTitle)
check("pinned: sections in order", keys(pinnedSections), ["pinned", "folders", "other"])
check(
    "pinned: a pinned FOLDER appears under Pinned, not under Folders",
    pinnedSections[0].items.map(\.name).contains("apple"),
    true
)
check(
    "pinned: the unpinned folder stays under Folders",
    pinnedSections[1].items.map(\.name),
    ["Zeta"]
)
check("pinned: the rest are files", pinnedSections[2].items.map(\.name), ["Alpha.md"])

check(
    "pinned: an empty Pinned section is dropped, not shown empty",
    keys(groupLibraryEntries(mixed, context: .init(group: .pinned, now: NOW), monthTitle: monthTitle)),
    ["folders", "other"]
)

// MARK: - Grouping: recent

let recentCtx = LibraryOrderingContext(group: .recent, recentlyRead: ["Alpha.md"], now: NOW)
let recentSections = groupLibraryEntries(mixed, context: recentCtx, monthTitle: monthTitle)
check("recent: folders keep their own leading section", recentSections[0].key, "folders")
check("recent: read files lift to the top", recentSections[1].items.map(\.name), ["Alpha.md"])
check("recent: the rest follow", recentSections[2].items.map(\.name), ["beta.md"])

// MARK: - Grouping: type

let typed = [
    file("a.md"), file("b.pdf"), file("c.png"), file("d.txt"),
    file("e.html"), file("f.mp3"), file("g.docx"), file("h.bin"), dir("Folder"),
]
let typeSections = groupLibraryEntries(
    typed, context: .init(group: .type, now: NOW), monthTitle: monthTitle)
check(
    "type: a fixed reading order, so a folder does not reshuffle as its mix changes",
    keys(typeSections),
    ["folders", "markdown", "text", "pdf", "image", "media", "doc", "html", "other"]
)
check("type: kinds map as classifyFile does", LibraryFileKind.of("x.HEIC"), LibraryFileKind.image)
check("type: an exported report is html, not text", LibraryFileKind.of("r.htm"), LibraryFileKind.html)
check("type: source files are text", LibraryFileKind.of("main.swift"), LibraryFileKind.text)
check("type: unknown sinks to other", LibraryFileKind.of("x.zzz"), LibraryFileKind.other)
check("type: no extension is other", LibraryFileKind.of("Makefile"), LibraryFileKind.other)

// MARK: - Grouping: date

let dated = [
    file("today.md", age: 0),
    file("threeDays.md", age: 3),
    file("lastMonth.md", age: 40),
    file("older.md", age: 400),
    dir("Folder"),
]
let dateSections = groupLibraryEntries(
    dated, context: .init(group: .date, now: NOW), monthTitle: monthTitle)
check("date: folders lead", dateSections[0].key, "folders")
check(
    "date: the last week is one section, not one per day",
    dateSections[1].items.map(\.name).sorted(),
    ["threeDays.md", "today.md"]
)
check("date: then months", dateSections.count, 4)
check(
    "date: newest month before oldest",
    (dateSections[2].titleLiteral ?? "") > (dateSections[3].titleLiteral ?? ""),
    true
)
check(
    "date: a month section is titled literally, not by key",
    dateSections[2].titleKey ?? "nil",
    "nil"
)

// An entry the filesystem gave no date sinks rather than claiming today.
let undated = [LibraryEntry(name: "nodate.md", path: "nodate.md", isDirectory: false, modified: nil)]
let undatedSections = groupLibraryEntries(
    undated, context: .init(group: .date, now: NOW), monthTitle: monthTitle)
check(
    "date: an undated entry does not land in the last week",
    undatedSections.first?.key != "recent",
    true
)

// MARK: - Empty

check(
    "an empty folder produces one empty section, not a crash",
    groupLibraryEntries([], context: .init(group: .none, now: NOW), monthTitle: monthTitle).count,
    1
)
check(
    "an empty folder groups to nothing at all",
    groupLibraryEntries([], context: .init(group: .date, now: NOW), monthTitle: monthTitle).count,
    0
)


// What can be read aloud (#833). By EXTENSION, not by kind: `.text` also
// covers `.json`, `.rs` and `.log`, and offering to read a stack trace aloud
// is not a feature. Must agree with `isSpeakable` in FileRow.tsx, plus the
// `.html` the article row and the gallery card already offer it on.
check("speakable: a note", libraryIsSpeakable(file("a.md")), true)
check("speakable: plain text", libraryIsSpeakable(file("a.txt")), true)
check("speakable: a saved article", libraryIsSpeakable(file("a.html")), true)
check("speakable: case does not matter", libraryIsSpeakable(file("A.MD")), true)
check("speakable: not json", libraryIsSpeakable(file("a.json")), false)
check("speakable: not source", libraryIsSpeakable(file("a.swift")), false)
check("speakable: not a log", libraryIsSpeakable(file("a.log")), false)
check("speakable: not a pdf", libraryIsSpeakable(file("a.pdf")), false)
check("speakable: not an image", libraryIsSpeakable(file("a.png")), false)
check("speakable: not a folder", libraryIsSpeakable(dir("Notes")), false)

// What can be PLAYED: a recording (a folder the listing found a manifest or
// an `audio.*` in) and a lone audio file. The row's disc is the same control
// as Listen, so the two rules must never both answer yes.
var recordingFolder = dir("Recording 2026-11-28 10-00-00")
recordingFolder.isRecording = true
check("playable: a recording", libraryIsPlayable(recordingFolder), true)
check("playable: not an ordinary folder", libraryIsPlayable(dir("Notes")), false)
check("playable: an audio file", libraryIsPlayable(file("audio.m4a")), true)
check("playable: case does not matter", libraryIsPlayable(file("Memo.WAV")), true)
check("playable: not video — that is QuickLook's", libraryIsPlayable(file("clip.mp4")), false)
check("playable: not a note", libraryIsPlayable(file("a.md")), false)
check("playable: a recording is not also speakable", libraryIsSpeakable(recordingFolder), false)
check("playable: an audio file is not also speakable", libraryIsSpeakable(file("audio.m4a")), false)

// Which folders are recordings — the desktop's rule: a manifest, or an
// `audio.*` file, whatever the folder is called.
check("recording: a manifest makes one", libraryNamesMakeRecording(["recording.json"]), true)
check("recording: so does the audio alone", libraryNamesMakeRecording(["audio.wav", "notes.md"]), true)
check(
    "recording: an evicted manifest still counts",
    libraryNamesMakeRecording([".recording.json.icloud"]), true)
check(
    "recording: an evicted audio file still counts",
    libraryNamesMakeRecording([".audio.m4a.icloud"]), true)
check("recording: a folder of notes is not one", libraryNamesMakeRecording(["a.md", "b.md"]), false)
check(
    "recording: separate tracks alone are not the mix",
    libraryNamesMakeRecording(["mic.m4a", "system.m4a"]), false)
check("recording: audio.json is not audio", libraryNamesMakeRecording(["audio.json"]), false)
check("recording: an empty folder is not one", libraryNamesMakeRecording([]), false)


// How a folder screen refreshes after its view settings changed. Getting this
// wrong is a CRASH, not a cosmetic slip: `reconfigureItems` keeps the existing
// cell and insists on its original registration, so using it across a
// list↔gallery switch raises "Attempted to dequeue a cell for a different
// registration". Build 65's first attempt died exactly there.
check("refresh: list to gallery rebuilds the cells",
    libraryRefreshKind(layoutChanged: true, densityChanged: false), LibraryRefreshKind.reload)
check("refresh: density alone reconfigures them",
    libraryRefreshKind(layoutChanged: false, densityChanged: true), LibraryRefreshKind.reconfigure)
check("refresh: both at once still rebuilds, never reconfigures",
    libraryRefreshKind(layoutChanged: true, densityChanged: true), LibraryRefreshKind.reload)
// Sort and group move items; the snapshot expresses that by itself.
check("refresh: sort or group needs neither",
    libraryRefreshKind(layoutChanged: false, densityChanged: false), LibraryRefreshKind.none)


// Searching a folder matches what the ROW SHOWS, not just the filename.
// Reported on build 66: "searching any string that is visible in the list
// eventually hides every item" — the rows showed article titles while the
// filter read `name`, so a capture saved as a timestamped slug could not be
// found by the title printed on it, and each extra character narrowed the
// result to nothing.
let capture = LibrarySearchable(
    name: "2026-06-24-101400-gartner-ai.html",
    title: "Gartner Predicts AI Coding Costs",
    site: "gartner.com",
    excerpt: "By 2028, AI coding costs will overtake…")
let note = LibrarySearchable(name: "Gamma.md", title: nil, site: nil, excerpt: nil)

check("search: an article is found by its TITLE", libraryMatchesFilter("Gartner Predicts", capture), true)
check("search: and by its site", libraryMatchesFilter("gartner.com", capture), true)
check("search: and by its standfirst", libraryMatchesFilter("2028", capture), true)
check("search: and still by its filename", libraryMatchesFilter("101400", capture), true)
check("search: case does not matter", libraryMatchesFilter("gARTNER", capture), true)
// The exact progression that emptied the list: "G" matched an unrelated note,
// "Gar" matched nothing, because only `name` was searched.
check("search: 'G' matches the note by name", libraryMatchesFilter("G", note), true)
check("search: 'Gar' no longer matches nothing", libraryMatchesFilter("Gar", capture), true)
check("search: a miss is still a miss", libraryMatchesFilter("zzz", capture), false)
// Swedish is read as often as English here.
check("search: diacritics are ignored",
    libraryMatchesFilter("andring",
        LibrarySearchable(name: "Ändringsdatum.md", title: nil, site: nil, excerpt: nil)), true)
check("search: an empty filter keeps everything", libraryMatchesFilter("", note), true)
check("search: whitespace alone keeps everything", libraryMatchesFilter("   ", note), true)
// A note has no header; it must not be lost because the fields are nil.
check("search: a plain note still matches its name", libraryMatchesFilter("gamma", note), true)

// MARK: - Sidecar files
//
// Both of these were read with a key the desktop has never written, and both
// failed silently: Pinned was empty in a library full of pins, and every
// progress ring was empty. The literals below are copied from the shapes in
// `src/lib/pins-file.ts` and `src/lib/reading-progress-file.ts` — if either
// side renames a key, one of these fails instead of a user noticing months
// later.

check("pins: the desktop's `paths` key is read",
    parseLibraryPins(#"{"paths":["Inbox/a.html","Notes/b.md"]}"#).sorted(),
    ["Inbox/a.html", "Notes/b.md"])
// The exact bug: `pinned` is what the native screen looked for, and is not a
// key the shared serializer has ever emitted.
check("pins: the key the native screen invented finds nothing",
    parseLibraryPins(#"{"pinned":["Inbox/a.html"]}"#), Set<String>())
check("pins: an empty file is no pins, not an error",
    parseLibraryPins(#"{"paths":[]}"#), Set<String>())
check("pins: malformed JSON degrades to no pins",
    parseLibraryPins("{not json"), Set<String>())
check("pins: a missing file degrades to no pins", parseLibraryPins(""), Set<String>())

let progressJSON = #"""
{"version":2,"items":{
  "Half.html":{"fraction":0.5,"openedAt":"2026-09-01T00:00:00Z"},
  "Done.html":{"fraction":1,"openedAt":"2026-09-01T00:00:00Z"},
  "Gone.html":{"fraction":0.9,"openedAt":null,"deleted":true},
  "Fresh.html":{"fraction":0,"openedAt":null}
}}
"""#
let progress = parseLibraryReadingProgress(progressJSON)
check("progress: entries come from `items`, not the top level", progress["Half.html"] ?? -1, 0.5)
check("progress: a finished article is 1", progress["Done.html"] ?? -1, 1.0)
check("progress: an unopened article is 0", progress["Fresh.html"] ?? -1, 0.0)
// A tombstone means the desktop deleted it; the row must not resurrect it.
check("progress: tombstones are dropped", progress["Gone.html"] == nil, true)
check("progress: the version field is not an entry", progress["version"] == nil, true)
// What the native screen actually did — walk the top level for a `progress`
// key — found neither `version` nor `items`, so every ring was empty.
check("progress: the old flat shape is no longer what we write",
    parseLibraryReadingProgress(#"{"Half.html":{"progress":0.5}}"#).isEmpty, true)
check("progress: malformed JSON degrades to nothing read",
    parseLibraryReadingProgress("{not json").isEmpty, true)

// A rebuild may redraw surviving rows ONLY when nothing else is about to.
// Build 69 crashed on every list/gallery switch because a rebuild reconfigured
// cells that were about to be replaced by a different class.
check("refresh: a plain rebuild may redraw its rows",
    libraryMayReconfigure(.none), true)
check("refresh: a density change must not — its own reconfigure follows",
    libraryMayReconfigure(.reconfigure), false)
check("refresh: a LAYOUT change must not — the cell class is changing",
    libraryMayReconfigure(.reload), false)

// MARK: - Home
//
// Home is the root listing CURATED: two cards, the chosen folders, the root's
// own files, and everything else under All Folders. The rules come from
// `LibraryBrowser.tsx`, and the one worth pinning is nil-vs-empty: they look
// the same on screen and mean opposite things to the hint.

let homeRoot = [
    dir("Inbox"), dir("Recordings"), dir("Essays"), dir("Archive 2024"),
    file("Prompt library.md"),
]

check("home: never curated shows the files and no folders",
    names(libraryHomeEntries(homeRoot, home: nil).map { LibrarySection(key: "x", items: [$0]) }),
    ["Prompt library.md"])
check("home: a chosen folder is listed",
    libraryHomeEntries(homeRoot, home: ["Essays"]).map(\.name),
    ["Essays", "Prompt library.md"])
// Both are cards. Listing them too is how a folder appeared twice.
check("home: Inbox is never listed, even when chosen",
    libraryHomeEntries(homeRoot, home: ["Inbox", "Essays"]).map(\.name),
    ["Essays", "Prompt library.md"])
check("home: Recordings is never listed either",
    libraryHomeEntries(homeRoot, home: ["Recordings"]).map(\.name),
    ["Prompt library.md"])
check("home: a chosen folder that has since gone is simply absent",
    libraryHomeEntries(homeRoot, home: ["Deleted"]).map(\.name),
    ["Prompt library.md"])

check("home file: folders are read in order",
    parseLibraryHome(#"{"version":1,"folders":["Essays","Archive 2024"]}"#) ?? [],
    ["Essays", "Archive 2024"])
check("home file: duplicates collapse",
    parseLibraryHome(#"{"version":1,"folders":["A","A","B"]}"#) ?? [],
    ["A", "B"])
// nil and [] look identical on screen and mean opposite things to the hint.
check("home file: an empty list is a CHOICE, not silence",
    parseLibraryHome(#"{"version":1,"folders":[]}"#) != nil, true)
check("home file: a missing file is silence", parseLibraryHome("") == nil, true)
check("home file: malformed is silence", parseLibraryHome("{oops") == nil, true)
check("home file: another version is silence",
    parseLibraryHome(#"{"version":2,"folders":["A"]}"#) == nil, true)

check("home hint: speaks before any choice is made",
    libraryHomeHintApplies(entries: homeRoot, home: nil, dismissed: false), true)
check("home hint: silent once a choice exists",
    libraryHomeHintApplies(entries: homeRoot, home: [], dismissed: false), false)
check("home hint: silent once dismissed",
    libraryHomeHintApplies(entries: homeRoot, home: nil, dismissed: true), false)
// A root holding only the Inbox hides nothing, so there is nothing to point at.
check("home hint: silent when there is no folder it could mean",
    libraryHomeHintApplies(entries: [dir("Inbox"), file("a.md")], home: nil, dismissed: false),
    false)

// MARK: - Folder appearance
//
// Read-only: the desktop sets a folder's icon and colour (#140) in
// `<folder>/.notesage/project.json`, and the phone shows it. The literals
// below come from `src/lib/folder-icon.ts`, so a rename on either side fails
// here rather than silently reverting a folder to the default.

check("appearance: an icon name maps to an SF Symbol",
    parseLibraryFolderAppearance(#"{"appearance":{"iconName":"Rocket"}}"#).symbol ?? "",
    "paperplane")
check("appearance: a colour index is kept",
    parseLibraryFolderAppearance(#"{"appearance":{"colorIndex":5}}"#).colorIndex ?? -1, 5)
check("appearance: both together",
    parseLibraryFolderAppearance(#"{"appearance":{"iconName":"Leaf","colorIndex":3}}"#),
    LibraryFolderAppearance(symbol: "leaf", colorIndex: 3))
// Independently optional on the desktop, so independently optional here.
check("appearance: an icon alone leaves the colour unset",
    parseLibraryFolderAppearance(#"{"appearance":{"iconName":"Star"}}"#).colorIndex == nil, true)
// An unknown name is the DEFAULT, never a guess: a folder wearing the wrong
// picture is worse than one wearing the plain folder.
check("appearance: an unknown icon falls back rather than approximating",
    parseLibraryFolderAppearance(#"{"appearance":{"iconName":"Nonesuch"}}"#).symbol == nil, true)
check("appearance: an index outside the palette is ignored",
    parseLibraryFolderAppearance(#"{"appearance":{"colorIndex":99}}"#).colorIndex == nil, true)
check("appearance: a negative index is ignored",
    parseLibraryFolderAppearance(#"{"appearance":{"colorIndex":-1}}"#).colorIndex == nil, true)
check("appearance: a project.json without one is empty",
    parseLibraryFolderAppearance(#"{"version":1}"#).isEmpty, true)
check("appearance: malformed JSON is empty", parseLibraryFolderAppearance("{oops").isEmpty, true)
check("appearance: a missing file is empty", parseLibraryFolderAppearance("").isEmpty, true)
// The palette is the desktop's, converted once. Eight, in its order.
check("appearance: eight colours, Red first and Pink last",
    libraryFolderTagColors.count, 8)
// Read the DESKTOP's list and require every name in it, rather than pinning a
// count. Adding an icon there and forgetting it here would otherwise show up
// as one folder quietly wearing the default, on a phone, months later.
// `#filePath`, not a path relative to the working directory: this binary is
// built into a temp dir and run from wherever the caller happened to be.
let repoRoot = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent()  // library-ordering-check/
    .deletingLastPathComponent()  // scripts/
    .deletingLastPathComponent()  // repo root
let iconSource =
    (try? String(
        contentsOf: repoRoot.appendingPathComponent("src/lib/folder-icon.ts"),
        encoding: .utf8)) ?? ""
// From the FIRST mention to the end: the name appears again further down in
// a lookup, and taking the last block found a slice with no entries in it.
let curatedBlock =
    iconSource.range(of: "CURATED_FOLDER_ICONS").map { String(iconSource[$0.lowerBound...]) } ?? ""
var curatedNames: [String] = []
for line in curatedBlock.components(separatedBy: "\n") {
    // A curated entry is `{ name: 'X', icon: Y }` — requiring BOTH keeps
    // unrelated `name:` lines elsewhere in the file out of the list.
    guard line.contains("icon:"), let r = line.range(of: "name: '") else { continue }
    let rest = line[r.upperBound...]
    guard let end = rest.firstIndex(of: "'") else { continue }
    curatedNames.append(String(rest[..<end]))
}
check("appearance: the desktop's list was readable", curatedNames.count > 40, true)
let unmapped = curatedNames.filter { librarySymbolForFolderIcon[$0] == nil }
check("appearance: every curated icon has an SF Symbol", unmapped.joined(separator: ","), "")

// MARK: - The reconfigure gate
//
// Five review rounds, five criticals, each one caused by the fix before it.
// These are the cases that were learned the expensive way; every one of them
// is a bug that actually shipped or was one review away from shipping.

var gate = LibraryReconfigureGate()
check("gate: open by default, rows go straight through",
    gate.request(["a", "b"]), ["a", "b"])

// 1. Build 69: reconfiguring across a cell-class change.
_ = gate.beginLayoutChange()
check("gate: shut while the cell class is changing", gate.request(["a"]), [String]())

// 2. Deferred, not dropped — a density toggle that appeared to do nothing.
let flushed = gate.finishLayoutChange(gate.generation)?.sorted() ?? []
check("gate: what was held is drawn when the change completes", flushed, ["a"])
check("gate: and the backlog is emptied", gate.deferred.isEmpty, true)
check("gate: reopened", gate.request(["c"]), ["c"])

// 3. Two overlapping changes. The FIRST completion must not reopen the gate:
//    its swap is done, the second one's is not.
var overlap = LibraryReconfigureGate()
let first = overlap.beginLayoutChange()
let second = overlap.beginLayoutChange()
_ = overlap.request(["x"])
check("gate: a superseded completion is ignored",
    overlap.finishLayoutChange(first) == nil, true)
check("gate: and leaves the gate SHUT", overlap.request(["y"]), [String]())
check("gate: the newest completion drains everything held",
    overlap.finishLayoutChange(second)?.sorted() ?? [], ["x", "y"])
check("gate: open again afterwards", overlap.request(["z"]), ["z"])

// Three deep, the same rule.
var deep = LibraryReconfigureGate()
let g1 = deep.beginLayoutChange()
let g2 = deep.beginLayoutChange()
let g3 = deep.beginLayoutChange()
_ = deep.request(["p"])
check("gate: three deep — first ignored", deep.finishLayoutChange(g1) == nil, true)
check("gate: three deep — second ignored", deep.finishLayoutChange(g2) == nil, true)
check("gate: three deep — the last one drains",
    deep.finishLayoutChange(g3) ?? [], ["p"])

// A completion arriving twice must not reopen a change that came after it.
var replay = LibraryReconfigureGate()
let once = replay.beginLayoutChange()
_ = replay.finishLayoutChange(once)
let again = replay.beginLayoutChange()
_ = replay.request(["q"])
check("gate: a stale token cannot reopen a later change",
    replay.finishLayoutChange(once) == nil, true)
check("gate: still shut for the live one", replay.request(["r"]), [String]())
check("gate: and the live token drains both",
    replay.finishLayoutChange(again)?.sorted() ?? [], ["q", "r"])

// Nothing held is nothing to draw — not a nil, not a crash.
var idle = LibraryReconfigureGate()
let only = idle.beginLayoutChange()
check("gate: a change with nothing held flushes empty",
    idle.finishLayoutChange(only) ?? ["unexpected"], [String]())

// --- scroll memory ---------------------------------------------------------

var mem = LibraryScrollMemory()
mem.remember("Work/a.md", for: "Work")
check("scroll: remembers the row at the top", mem.anchor(for: "Work") ?? "", "Work/a.md")
check("scroll: an unvisited screen has no anchor", mem.anchor(for: "Nope") == nil, true)

// A deleted folder must not hand its position to a new one of the same name.
mem.remember("Work/Q3/b.md", for: "Work/Q3")
mem.remember("Working/c.md", for: "Working")
mem.forget("Work")
check("scroll: forget drops the folder", mem.anchor(for: "Work") == nil, true)
check("scroll: and everything under it", mem.anchor(for: "Work/Q3") == nil, true)
check("scroll: but not a folder that merely shares a prefix",
    mem.anchor(for: "Working") ?? "", "Working/c.md")

// A rename carries the position — and rewrites the anchor, which names a
// path that moved with the folder.
var renamed = LibraryScrollMemory()
renamed.remember("Work/a.md", for: "Work")
renamed.remember("Work/Q3/b.md", for: "Work/Q3")
renamed.remember("Workshop/d.md", for: "Workshop")
renamed.rewrite(from: "Work", to: "Archive")
check("scroll: rename carries the screen", renamed.anchor(for: "Archive") ?? "", "Archive/a.md")
check("scroll: and its children", renamed.anchor(for: "Archive/Q3") ?? "", "Archive/Q3/b.md")
check("scroll: leaving the old key empty", renamed.anchor(for: "Work") == nil, true)
check("scroll: and a prefix-sharing sibling alone",
    renamed.anchor(for: "Workshop") ?? "", "Workshop/d.md")

// Renaming a FILE moves no screen key — a file is never a screen — but it is
// very likely some folder's anchor. Missing this meant the commonest rename
// of all silently dropped the position it was supposed to carry.
var leaf = LibraryScrollMemory()
leaf.remember("Notes/x.md", for: "Notes")
leaf.rewrite(from: "Notes/x.md", to: "Notes/y.md")
check("scroll: a renamed FILE is followed by the folder resting on it",
    leaf.anchor(for: "Notes") ?? "", "Notes/y.md")

// Filing a file into another folder is the same shape.
var filed = LibraryScrollMemory()
filed.remember("Inbox/a.html", for: "Inbox")
filed.rewrite(from: "Inbox/a.html", to: "Essays/a.html")
check("scroll: a moved file is followed too",
    filed.anchor(for: "Inbox") ?? "", "Essays/a.html")

// A folder rename has to move the key AND fix references from elsewhere.
var both = LibraryScrollMemory()
both.remember("Work/a.md", for: "Work")
both.remember("Work/a.md", for: "Other")
both.rewrite(from: "Work", to: "Archive")
check("scroll: folder rename moves the key", both.anchor(for: "Archive") ?? "", "Archive/a.md")
check("scroll: and fixes a reference from an unrelated screen",
    both.anchor(for: "Other") ?? "", "Archive/a.md")

// A rename can land on a key that already exists — a stale entry left by a
// delete that never reached `forget`. One anchor wins; what must NOT happen
// is `order` keeping the key twice, which desyncs it from `anchors`.
var collide = LibraryScrollMemory()
collide.remember("B/old.md", for: "B")
collide.remember("A/new.md", for: "A")
collide.rewrite(from: "A", to: "B")
check("scroll: a collision keeps the renamed folder's anchor",
    collide.anchor(for: "B") ?? "", "B/new.md")
check("scroll: and leaves no duplicate key", collide.order.count, 1)
check("scroll: so order and anchors still agree",
    collide.order.count == collide.anchors.count, true)

// Bounded: a long session walking a big library cannot grow this forever.
var bounded = LibraryScrollMemory(limit: 3)
for name in ["a", "b", "c", "d"] { bounded.remember(name + "/x.md", for: name) }
check("scroll: the oldest entry is evicted", bounded.anchor(for: "a") == nil, true)
check("scroll: the newest are kept", bounded.anchor(for: "d") != nil, true)
check("scroll: and the limit holds", bounded.anchors.count, 3)

// Touching a key makes it recent again, so the folder you keep coming back
// to is not the one evicted.
var lru = LibraryScrollMemory(limit: 2)
lru.remember("a/1.md", for: "a")
lru.remember("b/1.md", for: "b")
lru.remember("a/2.md", for: "a")
lru.remember("c/1.md", for: "c")
check("scroll: a re-remembered key survives eviction", lru.anchor(for: "a") ?? "", "a/2.md")
check("scroll: the untouched one goes", lru.anchor(for: "b") == nil, true)

// --- choosing the target ---------------------------------------------------

check("target: the remembered row, when it is still listed",
    libraryScrollTarget("b.md", in: ["a.md", "b.md", "c.md"]) ?? "", "b.md")
// Deleted, filed elsewhere, or hidden by a filter — scrolling to a neighbour
// would be a guess.
check("target: nothing when the row is gone",
    libraryScrollTarget("b.md", in: ["a.md", "c.md"]) == nil, true)
check("target: nothing when there is no anchor",
    libraryScrollTarget(nil, in: ["a.md"]) == nil, true)

// --- article hero -----------------------------------------------------------

let bigPayload = String(repeating: "A", count: 600)
let withHero = "<h1>T</h1><img class=\"hero\" src=\"data:image/png;base64,\(bigPayload)\"><p>body</p>"
check("hero: found in a capture", libraryArticleHeroBase64(withHero) ?? "", bigPayload)

check("hero: nil when there is no image",
    libraryArticleHeroBase64("<h1>T</h1><p>body</p>") == nil, true)

// A tracking pixel or a bullet glyph is not a hero.
check("hero: a tiny payload is not a hero",
    libraryArticleHeroBase64("<img src=\"data:image/gif;base64,R0lGODlhAQABAAAAACw=\">") == nil, true)

// A percent-encoded SVG is a valid data URI and not bytes to decode.
check("hero: a non-base64 data URI is skipped",
    libraryArticleHeroBase64("<img src=\"data:image/svg+xml,%3Csvg%20xmlns\">") == nil, true)

// The FIRST inlined image wins — our captures put the lead under the
// standfirst, and a later figure is not the hero.
let twoImages = "<img src=\"data:image/png;base64,\(bigPayload)\"><img src=\"data:image/png;base64,\(String(repeating: "B", count: 600))\">"
check("hero: the first image is the lead",
    (libraryArticleHeroBase64(twoImages) ?? "").hasPrefix("A"), true)

// An unterminated attribute must not run off the end of the document.
check("hero: an unclosed src is refused",
    libraryArticleHeroBase64("<img src=\"data:image/png;base64,AAAA") == nil, true)

// --- the lock screen's clock -------------------------------------------------
// The plate used to put the PARAGRAPH INDEX in the elapsed field and the
// paragraph COUNT in the duration field, so a 14-minute article announced
// itself as "-1:11" — 71 paragraphs read as 71 seconds (Peter, device,
// 2026-09-15). These assert the replacement is in seconds and answers to the
// rate.

// ~1000 characters at normal speed is about a minute of speech.
check("speech clock: normal rate is about a minute per thousand characters",
    (librarySpeechSeconds(characters: 1000, rate: 0.5) / 60).rounded(), 1.0)

// Twice the speed, half the time. This is the part a listener notices: the
// remaining time has to change when they change the rate.
check("speech clock: 2x speech takes half as long",
    librarySpeechSeconds(characters: 5000, rate: 1.0),
    librarySpeechSeconds(characters: 5000, rate: 0.5) / 2)

// And slower is longer, in the same proportion.
check("speech clock: 0.8x speech takes longer",
    librarySpeechSeconds(characters: 5000, rate: 0.4),
    librarySpeechSeconds(characters: 5000, rate: 0.5) / 0.8)

// An empty article has no duration — not a division by zero, and not a
// one-second track, which is what `max(count, 1)` used to publish.
check("speech clock: nothing to say takes no time",
    librarySpeechSeconds(characters: 0, rate: 0.5), 0.0)

// A non-positive rate is what the player normalises away on the way in; the
// clock must not divide by it either.
check("speech clock: a zero rate is read as normal speed",
    librarySpeechSeconds(characters: 1000, rate: 0),
    librarySpeechSeconds(characters: 1000, rate: 0.5))

// The real case from the report: 71 paragraphs of real prose is minutes, not
// seconds. The exact figure is an estimate; being in the right ORDER is not.
check("speech clock: a long article reads as minutes, not seconds",
    librarySpeechSeconds(characters: 14000, rate: 0.5) > 600, true)

// --- a search result that shows its reason ---------------------------------
let stand = "On keeping things you will never read again, and why that is not hoarding."

check("snippet: no query leaves the line alone",
    librarySearchSnippet(stand, matching: ""), stand)
check("snippet: a match already in view leaves the line alone",
    librarySearchSnippet(stand, matching: "keeping"), stand)
// The reported case: the match is past the truncation, so the row showed a
// result with nothing in it to explain the match.
check("snippet: a late match is brought into view",
    librarySearchSnippet(stand, matching: "hoarding").contains("hoarding"), true)
check("snippet: and the cut is marked",
    librarySearchSnippet(stand, matching: "hoarding").hasPrefix("…"), true)
check("snippet: short text is never windowed",
    librarySearchSnippet("tiny", matching: "tiny"), "tiny")
check("snippet: a query that matches nothing leaves the line alone",
    librarySearchSnippet(stand, matching: "zzz"), stand)
// Case folding — the row matches case-insensitively, so the window must too.
check("snippet: matching ignores case",
    librarySearchSnippet(stand, matching: "HOARDING").contains("hoarding"), true)

print(failures == 0 ? "\nall good" : "\n\(failures) failed")
exit(failures == 0 ? 0 : 1)
