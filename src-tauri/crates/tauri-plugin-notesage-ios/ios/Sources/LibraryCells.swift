//
//  The cells a folder is drawn with, and the loader that fills their pictures.
//
//  Part of the native browsing surface (#1000). Two cells — a list row and a
//  gallery card — and one loader shared by both.
//
//  The loader is the piece worth reading. Its web predecessor
//  (`mobile-thumbnails.ts` plus `useVisibleSoon`) needed a concurrency
//  limiter, a promise cache, a separate synchronous cache, an
//  `IntersectionObserver` with a hand-picked root margin, and a scroll-parent
//  walk to find the right root — and still produced two bugs in one afternoon
//  (blank tiles on remount, a lead that could not apply). Almost all of that
//  was reimplementing what `UICollectionView` does: cell reuse decides what is
//  worth drawing, prefetching decides what is worth starting, and a cached
//  image is just an image.
//
//  What remains here is the part that is genuinely ours: a disk cache that
//  survives launches, and cancelling work for a cell that has been reused.
//

import CryptoKit
import UIKit

// MARK: - Thumbnails

/// Loads a cell's picture, and gets out of the way when the cell is reused.
///
/// One per screen. Cancellation is by path rather than by token because the
/// caller that cancels — `cancelPrefetchingForItemsAt` — knows the entry, not
/// whatever handle a request returned.
final class ThumbnailLoader {
    /// Longest edge in points. A card is roughly 120pt wide at 3-across; the
    /// generator is asked for twice that so it stays sharp on a 3x screen
    /// without holding a press photo in memory per row.
    private static let maxPixel: CGFloat = 240

    private var inFlight: Set<String> = []
    /// Kept in memory for the life of the screen so a scroll back up does not
    /// re-read the disk cache. Bounded by `NSCache`, which evicts under
    /// pressure rather than growing until the app is killed.
    /// SHARED across screens, not per-instance. A `ThumbnailLoader` belongs to
    /// one `LibraryFolderScreen`, so a per-instance cache was empty every time
    /// a folder was pushed again — which, with the disk cache refusing every
    /// key (see `diskKey`), meant every thumbnail was regenerated on every
    /// visit. `NSCache` evicts under pressure, so sharing it is bounded.
    private static let memory = NSCache<NSString, UIImage>()
    private var memory: NSCache<NSString, UIImage> { Self.memory }

    init() {
        // A few hundred thumbnails at 240pt is tens of megabytes; the count
        // limit is the cheap guard, and NSCache drops the rest under pressure.
        memory.countLimit = 300
    }

    /// What is already known, WITHOUT waiting — read during cell
    /// configuration, so a reused cell showing a file it has drawn before
    /// never blanks first. That exact omission is what made the blink worse
    /// rather than better on the web side (build 61).
    func cached(_ rel: String) -> UIImage? {
        // MEMORY ONLY. This runs inside the cell-registration closure, which
        // UIKit calls on the main thread for every cell as it scrolls, and
        // `ThumbnailCache.get` is a synchronous file read plus an mtime
        // touch. The disk is consulted on the background queue in `start`
        // instead, so a cold thumbnail costs a frame rather than a stutter.
        memory.object(forKey: Self.cacheKey(rel, dark: Self.isDark) as NSString)
    }

    /// Whether the app is in dark mode right now. Read per request rather than
    /// captured: a note preview is drawn in these colours, and one cached
    /// under the wrong theme lasts the whole session.
    /// The app's current appearance.
    ///
    /// `UITraitCollection.current` is only dependable inside a trait-aware
    /// context (drawing, `resolvedColor(with:)`, `traitCollectionDidChange`),
    /// and this is read from cell-registration closures and background
    /// completions. The key window's trait collection is the app's actual
    /// appearance and is valid to read anywhere on the main thread; the
    /// `current` value is the fallback for a call before there is a window.
    private static var isDark: Bool {
        let window = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
            .first { $0.isKeyWindow }
        let style = window?.traitCollection.userInterfaceStyle
            ?? UITraitCollection.current.userInterfaceStyle
        return style == .dark
    }

    /// The DISK cache's key, which must be a bare hex digest.
    ///
    /// `ThumbnailCache.isValidKey` accepts only `[0-9a-f]` — deliberately, so
    /// that no key can be "cleaned" into one that collides with another and
    /// serves the wrong picture. The descriptive keys below (`ql:<path>`,
    /// `note:dark:<path>`) contain `:`, `/`, `.` and capitals, so every one
    /// of them was REFUSED: `get` missed every time and `put` silently did
    /// nothing. The disk cache had never held a single entry for this surface
    /// — every thumbnail was redrawn on each return to a folder and on each
    /// launch, while the PRD and this file both claimed it survived launches.
    ///
    /// Hashing keeps the descriptive key as the thing we reason about and
    /// gives the cache the shape it demands. Distinct from the web
    /// pipeline's digests because the input strings differ.
    private static func diskKey(_ rel: String, dark: Bool) -> String {
        let descriptive = cacheKey(rel, dark: dark)
        let digest = SHA256.hash(data: Data(descriptive.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    /// What the key MEANS — used for the in-memory cache, where any string
    /// will do, and as the input to `diskKey`.
    private static func cacheKey(_ rel: String, dark: Bool) -> String {
        isNote(rel) ? noteKey(rel, dark: dark) : key(rel)
    }

    /// Which pipeline a file goes through. A note is DRAWN by us; everything
    /// else QuickLook renders better than we could.
    private static func isNote(_ rel: String) -> Bool {
        let kind = LibraryFileKind.of(rel)
        return kind == .markdown || kind == .text
    }

    func prefetch(_ entry: LibraryEntry) {
        guard cached(entry.path) == nil else { return }
        start(entry.path)
    }

    func cancel(_ rel: String) {
        inFlight.remove(rel)
    }

    /// Fill a cell, now if possible and later if not.
    ///
    /// `appearance` is the folder's custom icon and colour where the Mac set
    /// one (#140); it is empty for files, which never have one.
    func load(
        _ entry: LibraryEntry, into cell: LibraryThumbnailCell,
        appearance: LibraryFolderAppearance = LibraryFolderAppearance()
    ) {
        guard !entry.isDirectory else {
            cell.showIcon(for: entry, appearance: appearance)
            return
        }
        if let image = cached(entry.path) {
            cell.showThumbnail(image)
            return
        }
        cell.showIcon(for: entry, appearance: appearance)
        start(entry.path) { [weak cell] image in
            // The cell may have been reused for another file while this ran —
            // `representedPath` is the check that stops a picture landing on
            // the wrong row.
            guard let cell, cell.representedPath == entry.path else { return }
            cell.showThumbnail(image)
        }
    }

    private static func key(_ rel: String) -> String {
        // A QuickLook picture is theme-independent; a note preview is DRAWN in
        // the app's colours, so it carries the theme. Same reasoning as the
        // web cache's `theme:path` key, and the same failure if it is left
        // out: a light preview cached in a dark app for the whole session.
        "ql:\(rel)"
    }

    private static func noteKey(_ rel: String, dark: Bool) -> String {
        "note:\(dark ? "dark" : "light"):\(rel)"
    }

    /// How many lines of a note its preview shows. The same ten the web
    /// pipeline used — enough to recognise the note, cheap to draw.
    private static let previewLines = 10

    /// Draw a note's first lines, in the app's colours.
    ///
    /// NOT QuickLook. QuickLook renders a `.md` file as a white page of raw
    /// text, which in a dark app is a stack of glaring white tiles — and the
    /// web pipeline did not do that either: it rendered the source through
    /// comrak in the app's theme.
    ///
    /// This draws the SOURCE rather than rendered markdown, which is the one
    /// place the native surface is currently poorer than the web one. Going
    /// through comrak means an HTML render per cell, and a `WKWebView` per
    /// cell at three-across is the obvious wrong answer; doing it properly
    /// needs an offscreen renderer and a measurement, and that is a follow-up
    /// rather than a guess. Source text in the right colours beats a white
    /// rectangle today.
    private func drawNotePreview(_ rel: String, size: CGSize, dark: Bool) -> UIImage? {
        guard let raw = try? LibraryAccess.readFile(rel) else { return nil }
        var body = raw
        // Strip a leading YAML frontmatter block, mirroring the web preview.
        if body.hasPrefix("---\n"), let end = body.range(of: "\n---", range: body.index(body.startIndex, offsetBy: 3)..<body.endIndex) {
            body = String(body[end.upperBound...])
        }
        let text = body.split(separator: "\n", omittingEmptySubsequences: false)
            .prefix(Self.previewLines)
            .joined(separator: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }

        let traits = UITraitCollection(userInterfaceStyle: dark ? .dark : .light)
        let renderer = UIGraphicsImageRenderer(size: size)
        return renderer.image { context in
            UIColor.secondarySystemBackground.resolvedColor(with: traits).setFill()
            context.fill(CGRect(origin: .zero, size: size))
            let paragraph = NSMutableParagraphStyle()
            paragraph.lineBreakMode = .byTruncatingTail
            // Sized against the IMAGE, not the tile. The preview is rendered
            // at `maxPixel` (240) and shown at 40–72pt, so a font chosen for
            // the tile arrives about a third of its intended size — the first
            // attempt used 7pt and landed at roughly 2pt, a grey smudge. Ten
            // lines across 240px is ~24px a line, so ~17px is the size that
            // fills the tile the way the web preview did.
            let inset: CGFloat = size.width / 16
            (text as NSString).draw(
                in: CGRect(
                    x: inset, y: inset,
                    width: size.width - inset * 2, height: size.height - inset * 2),
                withAttributes: [
                    .font: UIFont.systemFont(ofSize: size.width / 14),
                    .foregroundColor: UIColor.label.resolvedColor(with: traits),
                    .paragraphStyle: paragraph,
                ])
        }
    }

    private func start(_ rel: String, completion: ((UIImage) -> Void)? = nil) {
        guard !inFlight.contains(rel) else { return }
        inFlight.insert(rel)

        // The disk cache, off the main thread, BEFORE regenerating anything:
        // a hit here is a file read, a miss costs a failed open. Either way it
        // must not happen in `cached()`, which runs per cell while scrolling.
        let dark = Self.isDark
        let disk = Self.diskKey(rel, dark: dark)
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let data = ThumbnailCache.get(disk), let image = UIImage(data: data) else {
                DispatchQueue.main.async { self?.generate(rel, completion: completion) }
                return
            }
            DispatchQueue.main.async {
                guard let self else { return }
                let wasCancelled = !self.inFlight.contains(rel)
                self.inFlight.remove(rel)
                self.memory.setObject(image, forKey: Self.cacheKey(rel, dark: dark) as NSString)
                if !wasCancelled { completion?(image) }
            }
        }
    }

    /// Draw or render the thumbnail, the disk having missed.
    private func generate(_ rel: String, completion: ((UIImage) -> Void)? = nil) {
        if Self.isNote(rel) {
            let dark = Self.isDark
            let size = CGSize(width: Self.maxPixel, height: Self.maxPixel)
            // Off the main thread: it is a file read plus a text render, and
            // this runs for every note in the folder.
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                let image = self?.drawNotePreview(rel, size: size, dark: dark)
                DispatchQueue.main.async {
                    guard let self else { return }
                    let wasCancelled = !self.inFlight.contains(rel)
                    self.inFlight.remove(rel)
                    guard let image else { return }
                    let key = Self.cacheKey(rel, dark: dark)
                    self.memory.setObject(image, forKey: key as NSString)
                    if let data = image.pngData() {
                        ThumbnailCache.put(Self.diskKey(rel, dark: dark), data)
                    }
                    if !wasCancelled { completion?(image) }
                }
            }
            return
        }

        // A saved article shows its OWN picture. `QLThumbnailGenerator` renders
        // the file, and for an HTML file that is a miniature web page — a
        // title, a small image and three paragraphs of body text shrunk to
        // forty points, which reads as a grey smudge and says nothing about
        // the article. Read-later apps show the lead image; so do we.
        //
        // Falls through to the page render when the capture has no image.
        if ArticleMeta.isCandidate(rel) {
            let size = CGSize(width: Self.maxPixel, height: Self.maxPixel)
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                let hero = Self.articleHero(rel).flatMap { UIImage(data: $0) }
                let filled = hero.map { Self.fill($0, into: size) }
                DispatchQueue.main.async {
                    guard let self else { return }
                    guard let filled, let data = filled.pngData() else {
                        // No image in the capture: the page render is still
                        // better than nothing.
                        self.generateByQuickLook(rel, completion: completion)
                        return
                    }
                    let wasCancelled = !self.inFlight.contains(rel)
                    self.inFlight.remove(rel)
                    self.memory.setObject(filled, forKey: Self.cacheKey(rel, dark: Self.isDark) as NSString)
                    ThumbnailCache.put(Self.diskKey(rel, dark: Self.isDark), data)
                    if !wasCancelled { completion?(filled) }
                }
            }
            return
        }

        generateByQuickLook(rel, completion: completion)
    }

    /// A saved article's own lead image, decoded from the document.
    ///
    /// Lives here rather than on `LibraryAccess` because that file is
    /// compiled into the APP target as well as this package, so it cannot see
    /// `libraryArticleHeroBase64` — which is package-only, being testable on
    /// macOS. Worth knowing before moving anything else onto it.
    ///
    /// Synchronous and for a background queue: it reads the whole capture.
    private static func articleHero(_ rel: String) -> Data? {
        guard let root = try? LibraryAccess.resolveRoot() else { return nil }
        let scoped = root.startAccessingSecurityScopedResource()
        defer { if scoped { root.stopAccessingSecurityScopedResource() } }
        guard let html = try? String(contentsOf: root.appendingPathComponent(rel), encoding: .utf8),
            let payload = libraryArticleHeroBase64(html)
        else { return nil }
        return Data(base64Encoded: payload, options: .ignoreUnknownCharacters)
    }

    /// Crop to fill a square, centred.
    ///
    /// A hero is wide — 1200x630 in our own captures — and letterboxing it
    /// into a square tile wastes half the tile on background. Filling is what
    /// the row's fixed slot expects, and what every listing of articles does.
    private static func fill(_ image: UIImage, into size: CGSize) -> UIImage {
        let scale = max(size.width / image.size.width, size.height / image.size.height)
        let drawn = CGSize(width: image.size.width * scale, height: image.size.height * scale)
        let origin = CGPoint(x: (size.width - drawn.width) / 2, y: (size.height - drawn.height) / 2)
        return UIGraphicsImageRenderer(size: size).image { _ in
            image.draw(in: CGRect(origin: origin, size: drawn))
        }
    }

    private func generateByQuickLook(_ rel: String, completion: ((UIImage) -> Void)?) {
        LibraryAccess.thumbnail(rel, maxPixel: Self.maxPixel) { [weak self] result in
            DispatchQueue.main.async {
                guard let self else { return }
                // Cancelled while it ran: the work is finished anyway, so the
                // result is still worth caching — it is the CELL that must not
                // be touched.
                let wasCancelled = !self.inFlight.contains(rel)
                self.inFlight.remove(rel)
                guard case .success(let data) = result, let image = UIImage(data: data) else {
                    return
                }
                let key = Self.cacheKey(rel, dark: Self.isDark)
                self.memory.setObject(image, forKey: key as NSString)
                ThumbnailCache.put(Self.diskKey(rel, dark: Self.isDark), data)
                if !wasCancelled { completion?(image) }
            }
        }
    }
}

// MARK: - Shared cell surface

/// What `ThumbnailLoader` needs of a cell, so the two cells share one loader.
protocol LibraryThumbnailCell: AnyObject {
    /// The entry this cell is currently drawing — the guard against a slow
    /// picture landing on a reused cell.
    var representedPath: String? { get }
    func showThumbnail(_ image: UIImage)
    func showIcon(for entry: LibraryEntry, appearance: LibraryFolderAppearance)
}

/// The colour a folder's appearance asks for, resolved for the current theme.
///
/// A dynamic colour rather than a fixed one: the desktop lightens every tag
/// for dark mode, and a single value is unreadable on one theme or the other.
/// `nil` when no colour was set, which leaves the tile its ordinary tint.
func libraryTagColor(_ index: Int?) -> UIColor? {
    guard let index, index >= 0, index < libraryFolderTagColors.count else { return nil }
    let pair = libraryFolderTagColors[index]
    return UIColor { traits in
        let c = traits.userInterfaceStyle == .dark ? pair.dark : pair.light
        return UIColor(red: c.0, green: c.1, blue: c.2, alpha: 1)
    }
}

/// How big the stand-in symbol is drawn inside a tile of `side` points.
///
/// An SF Symbol placed with `.center` draws at its NATURAL size — about
/// 17pt — whatever it is centred in. In a 72pt list tile that is a speck, and
/// on a gallery card it is lost entirely: the folder cards read as empty
/// rectangles rather than as folders (Peter, build 71). Proportional to the
/// tile, with a floor so a condensed 40pt tile still shows something.
func librarySymbolPointSize(forTileSide side: CGFloat) -> CGFloat {
    max(18, side * 0.42)
}

/// The SF Symbol that stands in for a file with no picture.
func librarySymbol(for entry: LibraryEntry) -> String {
    // A recording is a folder on disk and one thing to the reader.
    if entry.isDirectory { return entry.isRecording ? "waveform" : "folder" }
    switch LibraryFileKind.of(entry.name) {
    case .markdown: return "doc.text"
    case .text: return "chevron.left.forwardslash.chevron.right"
    case .pdf: return "doc.richtext"
    case .image: return "photo"
    case .media: return "play.rectangle"
    case .doc: return "doc"
    case .html: return "safari"
    case .other: return "doc"
    }
}

// MARK: - Listen

/// The read-aloud control on a row (#833): headphones to start, then Pause /
/// Play for the document being read, with a ring around the edge filling as
/// it is read.
///
/// It FLOATS over the row's right edge and reserves no width. It used to be a
/// 72pt column, which is a third of the text on a 393pt screen — titles that
/// had fitted on one line wrapped onto two (Peter, device, build 50). What it
/// covers, it covers as glass, so the words behind it stay visibly words.
///
/// The hit area is 44pt, Apple's minimum, around a 36pt disc — through the
/// button's own bounds, not through layout, so the row costs nothing for it.
final class ListenDisc: UIControl {
    /// A row's disc is 36pt with a 44pt hit area — Apple's minimum, taken
    /// through the control's bounds rather than through layout, so the row
    /// costs nothing for it. A gallery card's badge is smaller: 28pt over a
    /// ~120pt card at three across, where 36 covers a third of the picture.
    /// Both sizes are the web's (`ListenButton`'s `size: "row" | "card"`).
    enum Size {
        case row, card

        var diameter: CGFloat { self == .row ? 36 : 28 }
        var extent: CGFloat { self == .row ? 44 : 34 }
        var glyph: CGFloat { self == .row ? 15 : 12 }
    }

    private let size: Size

    private let blur = UIVisualEffectView(effect: UIBlurEffect(style: .systemThinMaterial))
    private let icon = UIImageView()
    private let ring = CAShapeLayer()

    var fraction: Double = 0 { didSet { setNeedsLayout() } }

    init(size: Size = .row) {
        self.size = size
        super.init(frame: .zero)

        blur.isUserInteractionEnabled = false
        blur.layer.cornerRadius = size.diameter / 2
        blur.clipsToBounds = true
        blur.translatesAutoresizingMaskIntoConstraints = false
        addSubview(blur)

        icon.contentMode = .center
        icon.tintColor = .label
        icon.isUserInteractionEnabled = false
        icon.translatesAutoresizingMaskIntoConstraints = false
        addSubview(icon)

        ring.fillColor = nil
        ring.strokeColor = UIColor.label.cgColor
        ring.lineWidth = 2
        ring.lineCap = .round
        layer.addSublayer(ring)

        NSLayoutConstraint.activate([
            blur.centerXAnchor.constraint(equalTo: centerXAnchor),
            blur.centerYAnchor.constraint(equalTo: centerYAnchor),
            blur.widthAnchor.constraint(equalToConstant: size.diameter),
            blur.heightAnchor.constraint(equalToConstant: size.diameter),
            icon.centerXAnchor.constraint(equalTo: centerXAnchor),
            icon.centerYAnchor.constraint(equalTo: centerYAnchor),
            widthAnchor.constraint(equalToConstant: size.extent),
            heightAnchor.constraint(equalToConstant: size.extent),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not used") }

    /// - Parameters:
    ///   - state: what read-aloud is doing, app-wide.
    ///   - isThisDocument: whether it is doing it to THIS row's document.
    ///   - idleSymbol: what the disc shows when this row is not the one
    ///     playing. Headphones for something to be read aloud; a play
    ///     triangle for a recording, which is sound already.
    func apply(
        _ state: LibrarySpeechState, isThisDocument: Bool, label: String,
        idleSymbol: String = "headphones"
    ) {
        let symbol: String
        if isThisDocument {
            symbol = state.playing ? "pause.fill" : "play.fill"
        } else {
            symbol = idleSymbol
        }
        icon.image = UIImage(
            systemName: symbol,
            withConfiguration: UIImage.SymbolConfiguration(pointSize: size.glyph, weight: .medium))
        // One owner of the audio session: no listening while a recording runs.
        isEnabled = !state.recording
        alpha = state.recording ? 0.4 : 1
        fraction = isThisDocument ? state.fraction : 0
        accessibilityLabel = label
        accessibilityTraits = .button
        isAccessibilityElement = true
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let inset = (size.extent - size.diameter) / 2 + ring.lineWidth / 2
        let rect = bounds.insetBy(dx: inset, dy: inset)
        guard fraction > 0, rect.width > 0 else {
            ring.path = nil
            return
        }
        // From twelve o'clock, clockwise — the direction a progress ring is
        // read, which is not the direction CoreGraphics counts angles in.
        let path = UIBezierPath(
            arcCenter: CGPoint(x: rect.midX, y: rect.midY),
            radius: rect.width / 2,
            startAngle: -.pi / 2,
            endAngle: -.pi / 2 + 2 * .pi * CGFloat(min(1, max(0, fraction))),
            clockwise: true)
        ring.path = path.cgPath
    }

    override func tintColorDidChange() {
        super.tintColorDidChange()
        ring.strokeColor = UIColor.label.cgColor
    }
}

// MARK: - List row

final class LibraryListCell: UICollectionViewCell, LibraryThumbnailCell {
    private(set) var representedPath: String?

    private let tile = UIImageView()
    private let titleLabel = UILabel()
    private let subtitleLabel = UILabel()
    /// The standfirst of a saved article (#836). One line, not the web row's
    /// two: the row height here is ABSOLUTE, and keeping it so is the whole
    /// reason a returning folder cannot reflow. A second line would have to
    /// come from self-sizing, and self-sizing is what made the web list jump
    /// when a late read changed a row's shape.
    private let excerptLabel = UILabel()
    private let progressBar = UIProgressView(progressViewStyle: .default)
    private let separator = UIView()
    private var tileSize: NSLayoutConstraint!
    private var rowHeight: NSLayoutConstraint!
    /// Read-aloud, floating over the row's right edge. Shown only for
    /// documents that can be read — a folder has nothing to say.
    let listen = ListenDisc()
    /// What the disc would act on. Held separately from `representedPath`
    /// because a tap must never be attributed to a row the cell has since
    /// been reused for.
    private(set) var listenPath: String?

    override init(frame: CGRect) {
        super.init(frame: frame)

        tile.contentMode = .scaleAspectFill
        tile.clipsToBounds = true
        tile.layer.cornerRadius = 8
        tile.backgroundColor = .secondarySystemFill
        tile.tintColor = .secondaryLabel

        titleLabel.font = .preferredFont(forTextStyle: .body)
        titleLabel.adjustsFontForContentSizeCategory = true
        titleLabel.numberOfLines = 1

        subtitleLabel.font = .preferredFont(forTextStyle: .footnote)
        subtitleLabel.adjustsFontForContentSizeCategory = true
        subtitleLabel.textColor = .secondaryLabel
        subtitleLabel.numberOfLines = 1

        excerptLabel.font = .preferredFont(forTextStyle: .subheadline)
        excerptLabel.adjustsFontForContentSizeCategory = true
        excerptLabel.textColor = .secondaryLabel
        excerptLabel.numberOfLines = 1

        progressBar.progressTintColor = .label
        progressBar.trackTintColor = .quaternaryLabel

        separator.backgroundColor = .separator

        let text = UIStackView(
            arrangedSubviews: [titleLabel, subtitleLabel, excerptLabel, progressBar])
        text.axis = .vertical
        text.spacing = 2
        text.alignment = .fill

        let row = UIStackView(arrangedSubviews: [tile, text])
        row.axis = .horizontal
        row.spacing = 12
        row.alignment = .center
        row.translatesAutoresizingMaskIntoConstraints = false
        separator.translatesAutoresizingMaskIntoConstraints = false
        listen.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(row)
        contentView.addSubview(separator)
        // Added AFTER the row, so it floats over the text rather than beside
        // it. The text stack keeps the full width and simply passes behind
        // the glass.
        contentView.addSubview(listen)

        tileSize = tile.widthAnchor.constraint(equalToConstant: 72)
        // A list section self-sizes its cells. The row's height is FIXED on
        // purpose — a row that grows when a late read lands is the jump this
        // screen exists to avoid — so it is pinned here rather than left to
        // the content. `defaultLow + 1` keeps it above the cell's own
        // estimated height without fighting the temporary
        // `UIView-Encapsulated-Layout-Height` UIKit installs while measuring.
        rowHeight = contentView.heightAnchor.constraint(equalToConstant: 88)
        rowHeight.priority = .required - 1
        rowHeight.isActive = true
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 16),
            row.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -16),
            row.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
            tileSize,
            tile.heightAnchor.constraint(equalTo: tile.widthAnchor),
            separator.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 16),
            separator.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            separator.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
            separator.heightAnchor.constraint(equalToConstant: 1 / UIScreen.main.scale),
            listen.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -8),
            listen.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not used") }

    override func prepareForReuse() {
        super.prepareForReuse()
        representedPath = nil
        listenPath = nil
        tile.image = nil
    }

    /// Draw the Listen control for this row, or hide it.
    ///
    /// `nil` speech means the host has not been given a state yet, which is
    /// the same as nothing playing. A folder, and anything that cannot be
    /// read aloud, has no control at all rather than a disabled one — an
    /// affordance that never does anything is worse than none.
    func configureListen(_ entry: LibraryEntry, speech: LibrarySpeechState, label: String) {
        // A recording (or a lone audio file) carries the same disc as Play:
        // one control, one place, whether the sound is synthesised or was
        // recorded. Which of the two a tap means is the screen's to decide.
        let playable = libraryIsPlayable(entry)
        let readable = libraryIsSpeakable(entry) || playable
        listen.isHidden = !readable
        listenPath = readable ? entry.path : nil
        guard readable else { return }
        listen.apply(
            speech, isThisDocument: speech.relPath == entry.path, label: label,
            idleSymbol: playable ? "play.fill" : "headphones")
    }

    func configure(
        _ entry: LibraryEntry, condensed: Bool, progress: Double, recentlyRead: Bool,
        article: ArticleRowText? = nil, query: String = ""
    ) {
        representedPath = entry.path

        // A saved article shows what it IS, not what it is called: the
        // capture's own title, its site and how long it takes to read (#836).
        // The filename is a timestamp and a slug, which told the reader
        // nothing — build 63 shipped with exactly that and it was the first
        // thing to fix.
        titleLabel.text = article?.title ?? entry.name
        // Unread weight — 600 against 400, the Mail convention minus the
        // ornament. A dot beside every row was clutter (2026-09-05).
        let unread = !entry.isDirectory && progress <= 0 && !recentlyRead
        titleLabel.font =
            unread
            ? .preferredFont(forTextStyle: .body).withWeight(.semibold)
            : .preferredFont(forTextStyle: .body)
        // An article's second line is `site · 4 min` — the date it was
        // clipped is the least interesting thing about it. Everything else
        // keeps the modified date.
        //
        // The two lines below are RESERVED for an article row even when their
        // text is not known yet, and that is the point rather than tidiness:
        // the text stack is centred in a fixed-height row, so a line that
        // appears later shifts the title up. Falling back to the modified
        // date was worse still — the row showed one fact and then swapped it
        // for another. A space holds the line without saying anything.
        let isArticle = article != nil
        subtitleLabel.text =
            isArticle
            ? (article?.subtitle ?? " ")
            : (entry.isDirectory ? nil : Self.dateText(entry.modified))
        subtitleLabel.isHidden = entry.isDirectory || (!isArticle && condensed)
        // Condensed is one line per row, so the standfirst goes — the same
        // rule the web row follows.
        // While filtering, window the standfirst so the matched word is
        // inside it — a result whose visible text does not contain the query
        // looks like a bug in the search.
        excerptLabel.text =
            condensed
            ? nil
            : (isArticle
                ? librarySearchSnippet(article?.excerpt ?? " ", matching: query)
                : nil)
        excerptLabel.isHidden = condensed || !isArticle
        progressBar.isHidden = progress <= 0 || progress >= 1
        progressBar.progress = Float(progress)
        // The slot is FIXED, so a late picture never reflows the row.
        tileSize.constant = condensed ? 40 : 72
        rowHeight.constant = condensed ? 56 : 88
    }

    func showThumbnail(_ image: UIImage) {
        tile.contentMode = .scaleAspectFill
        tile.image = image
    }

    func showIcon(for entry: LibraryEntry, appearance: LibraryFolderAppearance) {
        tile.contentMode = .center
        // Sized from the tile the symbol sits in, not left at its natural
        // 17pt — see `librarySymbolPointSize`.
        tile.preferredSymbolConfiguration = UIImage.SymbolConfiguration(
            pointSize: librarySymbolPointSize(forTileSide: tileSize.constant))
        // What the Mac set for this folder, where it set anything (#140).
        tile.image = UIImage(systemName: appearance.symbol ?? librarySymbol(for: entry))
        tile.tintColor = libraryTagColor(appearance.colorIndex) ?? .secondaryLabel
    }

    private static func dateText(_ modified: Double?) -> String? {
        guard let modified else { return nil }
        let formatter = DateFormatter()
        formatter.locale = .current
        formatter.dateStyle = .medium
        formatter.timeStyle = .none
        return formatter.string(from: Date(timeIntervalSince1970: modified))
    }
}

// MARK: - Gallery card

final class LibraryGridCell: UICollectionViewCell, LibraryThumbnailCell {
    /// Set while the card is showing a stand-in SYMBOL rather than a picture,
    /// so a re-layout knows to resize it — and cleared when a real thumbnail
    /// arrives, so a picture is never given a symbol's point size.
    private var iconEntry: LibraryEntry?

    private(set) var representedPath: String?

    private let picture = UIImageView()
    private let titleLabel = UILabel()
    /// Read-aloud, as a badge on the thumbnail's corner rather than a
    /// floating disc — a card has no right edge to spare. Same control, same
    /// states; the web card places it identically.
    let listen = ListenDisc(size: .card)
    private(set) var listenPath: String?

    override init(frame: CGRect) {
        super.init(frame: frame)

        picture.contentMode = .scaleAspectFill
        picture.clipsToBounds = true
        picture.layer.cornerRadius = 10
        picture.backgroundColor = .secondarySystemFill
        picture.tintColor = .secondaryLabel
        picture.translatesAutoresizingMaskIntoConstraints = false

        titleLabel.font = .preferredFont(forTextStyle: .caption1)
        titleLabel.adjustsFontForContentSizeCategory = true
        titleLabel.textAlignment = .center
        titleLabel.numberOfLines = 2

        let stack = UIStackView(arrangedSubviews: [picture, titleLabel])
        stack.axis = .vertical
        stack.spacing = 6
        stack.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(stack)
        listen.translatesAutoresizingMaskIntoConstraints = false
        // Over the picture's bottom-trailing corner, after the stack so it
        // sits above it.
        contentView.addSubview(listen)

        NSLayoutConstraint.activate([
            listen.trailingAnchor.constraint(equalTo: picture.trailingAnchor, constant: 4),
            listen.bottomAnchor.constraint(equalTo: picture.bottomAnchor, constant: 4),
            stack.topAnchor.constraint(equalTo: contentView.topAnchor),
            stack.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            stack.bottomAnchor.constraint(lessThanOrEqualTo: contentView.bottomAnchor),
            // Square picture, so a grid of mixed content reads as a grid.
            picture.heightAnchor.constraint(equalTo: picture.widthAnchor),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not used") }

    override func prepareForReuse() {
        super.prepareForReuse()
        representedPath = nil
        listenPath = nil
        picture.image = nil
    }

    /// Draw the Listen badge for this card, or hide it — same rule as the
    /// list row, so a note offers the control in the list and in the gallery
    /// or in neither. A control that appears in one view and not the other is
    /// a bug report.
    func configureListen(_ entry: LibraryEntry, speech: LibrarySpeechState, label: String) {
        // A recording (or a lone audio file) carries the same disc as Play:
        // one control, one place, whether the sound is synthesised or was
        // recorded. Which of the two a tap means is the screen's to decide.
        let playable = libraryIsPlayable(entry)
        let readable = libraryIsSpeakable(entry) || playable
        listen.isHidden = !readable
        listenPath = readable ? entry.path : nil
        guard readable else { return }
        listen.apply(
            speech, isThisDocument: speech.relPath == entry.path, label: label,
            idleSymbol: playable ? "play.fill" : "headphones")
    }

    func configure(
        _ entry: LibraryEntry, condensed: Bool, progress: Double, recentlyRead: Bool,
        article: ArticleRowText? = nil, query: String = ""
    ) {
        representedPath = entry.path
        // A card says what the article IS, for the same reason a row does
        // (#836). The two drifted: the list was given the capture's title and
        // the gallery was left on `entry.name`, so switching view turned
        // "Reading on purpose" into "2026-09-07-114500-reading-on-pu…".
        titleLabel.text = article?.title ?? entry.name
        titleLabel.numberOfLines = condensed ? 1 : 2
        let unread = !entry.isDirectory && progress <= 0 && !recentlyRead
        titleLabel.font =
            unread
            ? .preferredFont(forTextStyle: .caption1).withWeight(.semibold)
            : .preferredFont(forTextStyle: .caption1)
    }

    func showThumbnail(_ image: UIImage) {
        picture.contentMode = .scaleAspectFill
        iconEntry = nil
        picture.image = image
    }

    func showIcon(for entry: LibraryEntry, appearance: LibraryFolderAppearance) {
        picture.contentMode = .center
        iconEntry = entry
        applyIconSize()
        picture.image = UIImage(systemName: appearance.symbol ?? librarySymbol(for: entry))
        picture.tintColor = libraryTagColor(appearance.colorIndex) ?? .secondaryLabel
    }

    /// The card's width is only known after layout, and a gallery card is
    /// four across on a phone and wider on a pad — so the size is applied
    /// again whenever the card is laid out rather than guessed once.
    private func applyIconSize() {
        guard iconEntry != nil else { return }
        let side = min(picture.bounds.width, picture.bounds.height)
        guard side > 0 else { return }
        picture.preferredSymbolConfiguration = UIImage.SymbolConfiguration(
            pointSize: librarySymbolPointSize(forTileSide: side))
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        applyIconSize()
    }
}

// MARK: - Section header

final class LibrarySectionHeader: UICollectionReusableView {
    private let label = UILabel()

    override init(frame: CGRect) {
        super.init(frame: frame)
        // Matches the web layer's sticky header: a translucent band so the
        // content scrolling under it stays legible.
        let blur = UIVisualEffectView(effect: UIBlurEffect(style: .systemUltraThinMaterial))
        blur.translatesAutoresizingMaskIntoConstraints = false
        addSubview(blur)

        label.font = .preferredFont(forTextStyle: .footnote).withWeight(.semibold)
        label.adjustsFontForContentSizeCategory = true
        label.textColor = .secondaryLabel
        label.translatesAutoresizingMaskIntoConstraints = false
        addSubview(label)

        NSLayoutConstraint.activate([
            blur.topAnchor.constraint(equalTo: topAnchor),
            blur.bottomAnchor.constraint(equalTo: bottomAnchor),
            blur.leadingAnchor.constraint(equalTo: leadingAnchor),
            blur.trailingAnchor.constraint(equalTo: trailingAnchor),
            label.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 16),
            label.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor, constant: -16),
            label.topAnchor.constraint(equalTo: topAnchor, constant: 8),
            label.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -6),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not used") }

    func setTitle(_ title: String?) {
        label.text = title?.uppercased()
        isHidden = title == nil
    }
}

extension UIFont {
    /// A weight variant that keeps the Dynamic Type size it was given.
    func withWeight(_ weight: UIFont.Weight) -> UIFont {
        let descriptor = fontDescriptor.addingAttributes([
            .traits: [UIFontDescriptor.TraitKey.weight: weight]
        ])
        return UIFont(descriptor: descriptor, size: 0)
    }
}

// MARK: - Home

/// The Inbox and Recordings cards, pinned above Home's listing (#683).
///
/// Shared items land in `Inbox/`, but as an ordinary folder in an alphabetical
/// list, getting to them after sharing a few links meant scrolling or
/// switching the whole listing to sort-by-date (Peter, 2026-08-13). Apple
/// Notes answers the same problem the same way: a card above the folder list,
/// with a count, in a fixed position no sort or grouping can move.
///
/// Geometry deliberately matches a list row — the card is a row with an icon
/// where the thumbnail goes, not a different kind of object.
final class LibraryCardCell: UICollectionViewCell {
    private let icon = UIImageView()
    private let title = UILabel()
    private let trailing = UILabel()
    private let chevron = UIImageView()

    override init(frame: CGRect) {
        super.init(frame: frame)
        contentView.backgroundColor = .secondarySystemBackground
        contentView.layer.cornerRadius = 12
        contentView.layer.cornerCurve = .continuous

        icon.tintColor = .label
        icon.contentMode = .scaleAspectFit
        title.font = .preferredFont(forTextStyle: .body)
        title.adjustsFontForContentSizeCategory = true
        trailing.font = .preferredFont(forTextStyle: .subheadline)
        trailing.adjustsFontForContentSizeCategory = true
        trailing.textColor = .secondaryLabel
        chevron.image = UIImage(systemName: "chevron.right")
        chevron.tintColor = .tertiaryLabel
        chevron.contentMode = .scaleAspectFit

        for v in [icon, title, trailing, chevron] as [UIView] {
            v.translatesAutoresizingMaskIntoConstraints = false
            contentView.addSubview(v)
        }
        title.setContentHuggingPriority(.defaultLow, for: .horizontal)
        trailing.setContentCompressionResistancePriority(.required, for: .horizontal)

        NSLayoutConstraint.activate([
            icon.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 14),
            icon.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
            icon.widthAnchor.constraint(equalToConstant: 22),
            icon.heightAnchor.constraint(equalToConstant: 22),
            title.leadingAnchor.constraint(equalTo: icon.trailingAnchor, constant: 14),
            title.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
            trailing.leadingAnchor.constraint(
                greaterThanOrEqualTo: title.trailingAnchor, constant: 8),
            trailing.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
            chevron.leadingAnchor.constraint(equalTo: trailing.trailingAnchor, constant: 8),
            chevron.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -14),
            chevron.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
            chevron.widthAnchor.constraint(equalToConstant: 12),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not used") }

    /// `badge` wins over `count` when non-zero and draws in the accent — the
    /// Inbox's unread number, which is the one thing on Home worth looking at
    /// twice. `count` is the plain child count, `nil` for a folder that does
    /// not exist yet, where a "0" would read as a broken card rather than an
    /// empty one.
    func configure(symbol: String, name: String, count: Int?, badge: Int?) {
        icon.image = UIImage(systemName: symbol)
        title.text = name
        if let badge, badge > 0 {
            trailing.text = "\(badge)"
            trailing.textColor = contentView.tintColor
            trailing.font = .preferredFont(forTextStyle: .subheadline).withWeight(.semibold)
        } else {
            trailing.text = count.map { "\($0)" } ?? ""
            trailing.textColor = .secondaryLabel
            trailing.font = .preferredFont(forTextStyle: .subheadline)
        }
        accessibilityLabel = name
        isAccessibilityElement = true
        accessibilityTraits = .button
    }
}

/// "All Folders" — the way to the uncurated root.
///
/// Home shows the chosen folders; everything else waits here. Without it a
/// folder kept off Home would be reachable only by searching for it, which is
/// not a thing anyone guesses.
final class LibraryActionCell: UICollectionViewCell {
    private let icon = UIImageView()
    private let title = UILabel()
    private let chevron = UIImageView()

    override init(frame: CGRect) {
        super.init(frame: frame)
        icon.tintColor = .secondaryLabel
        icon.contentMode = .scaleAspectFit
        title.font = .preferredFont(forTextStyle: .body)
        title.adjustsFontForContentSizeCategory = true
        chevron.image = UIImage(systemName: "chevron.right")
        chevron.tintColor = .tertiaryLabel
        chevron.contentMode = .scaleAspectFit

        for v in [icon, title, chevron] as [UIView] {
            v.translatesAutoresizingMaskIntoConstraints = false
            contentView.addSubview(v)
        }
        NSLayoutConstraint.activate([
            icon.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 16),
            icon.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
            icon.widthAnchor.constraint(equalToConstant: 20),
            icon.heightAnchor.constraint(equalToConstant: 20),
            title.leadingAnchor.constraint(equalTo: icon.trailingAnchor, constant: 14),
            title.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
            chevron.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -16),
            chevron.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
            chevron.widthAnchor.constraint(equalToConstant: 12),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not used") }

    func configure(symbol: String, title text: String) {
        icon.image = UIImage(systemName: symbol)
        title.text = text
        accessibilityLabel = text
        isAccessibilityElement = true
        accessibilityTraits = .button
    }
}

/// The one-off tip saying where the folders went.
///
/// Shown only before any Home choice has been made, and dismissible — a tip
/// that cannot be got rid of is an advert. `libraryHomeHintApplies` decides;
/// this only draws.
final class LibraryHintCell: UICollectionViewCell {
    private let label = UILabel()
    private let close = UIButton(type: .system)
    private var onDismiss: (() -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        label.font = .preferredFont(forTextStyle: .footnote)
        label.adjustsFontForContentSizeCategory = true
        label.textColor = .secondaryLabel
        label.numberOfLines = 0
        close.setImage(UIImage(systemName: "xmark"), for: .normal)
        close.tintColor = .secondaryLabel
        close.addTarget(self, action: #selector(dismissTapped), for: .touchUpInside)

        for v in [label, close] as [UIView] {
            v.translatesAutoresizingMaskIntoConstraints = false
            contentView.addSubview(v)
        }
        close.setContentCompressionResistancePriority(.required, for: .horizontal)
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 16),
            label.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 10),
            label.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -10),
            close.leadingAnchor.constraint(equalTo: label.trailingAnchor, constant: 12),
            close.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -14),
            close.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
            close.widthAnchor.constraint(equalToConstant: 22),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not used") }

    func configure(text: String, onDismiss: @escaping () -> Void) {
        label.text = text
        self.onDismiss = onDismiss
    }

    @objc private func dismissTapped() { onDismiss?() }
}
