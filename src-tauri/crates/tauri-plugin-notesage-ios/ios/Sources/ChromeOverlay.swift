import AVKit
import Combine
import SwiftUI
import UIKit
import WebKit

/// Native chrome overlay — REAL Liquid Glass buttons floating over the
/// webview (issue #581 follow-up: CSS can approximate the material but not
/// the interruptible spring physics; these are genuine `.buttonStyle(.glass)`
/// controls on iOS 26, with a bordered fallback on older systems).
///
/// Architecture: the web app declares what chrome it wants
/// (`setChrome` plugin call → `ChromeSpec`), this manager hosts one small
/// `UIHostingController` per corner pinned to the safe area ABOVE the
/// webview, and button taps are forwarded back into the page as
/// `notesage:chrome` CustomEvents — the same bridge shape as the keyboard
/// forwarder. Each host is sized to its button, so the web content around
/// the chrome keeps receiving touches untouched.
/// A view whose only content is a vertical alpha gradient of the system
/// background — nearly opaque at the status-bar edge, fully transparent at
/// its lower edge, so the top row reads as a soft band rather than a
/// toolbar (Peter's reference). A UIView subclass (not a bare layer) so the
/// gradient tracks bounds changes automatically.
final class GradientScrimView: UIView {
  override class var layerClass: AnyClass { CAGradientLayer.self }

  override init(frame: CGRect) {
    super.init(frame: frame)
    apply()
  }
  required init?(coder: NSCoder) {
    super.init(coder: coder)
    apply()
  }

  /// Re-resolve on light/dark flips — cgColor snapshots a dynamic UIColor at
  /// assignment time and would otherwise stay stale.
  override func traitCollectionDidChange(_ previous: UITraitCollection?) {
    super.traitCollectionDidChange(previous)
    apply()
  }

  private func apply() {
    guard let gradient = layer as? CAGradientLayer else { return }
    let bg = UIColor.systemBackground.resolvedColor(with: traitCollection)
    gradient.colors = [
      bg.withAlphaComponent(0.92).cgColor,
      bg.withAlphaComponent(0.55).cgColor,
      bg.withAlphaComponent(0).cgColor,
    ]
    gradient.locations = [0, 0.55, 1]
  }
}

struct ChromeMenuItemSpec: Decodable, Equatable {
  let id: String
  let title: String
  /// Optional SF Symbol shown beside the title in the UIMenu row.
  let icon: String?
  /// When present, the row renders selection state (checkmark when true) —
  /// used by pick-one menus like the sort control (#632).
  let selected: Bool?
  /// Start a new menu section (divider) before this entry.
  let sectionBreak: Bool?
}

struct ChromeItemSpec: Decodable, Equatable {
  let id: String
  /// SF Symbol name (e.g. "chevron.backward", "arrow.clockwise").
  let icon: String
  /// Native UIMenu. Default: long-press menu (Files' held-back-button
  /// hierarchy) with tap firing `id`. With `menuOnTap`, the TAP opens the
  /// menu and `id` never fires. (The earlier "tap-menu doesn't work" theory
  /// was wrong — the dead taps were the search host swallowing them; the
  /// breadcrumb's pure Menu proves the variant works.)
  let menu: [ChromeMenuItemSpec]?
  /// When true, tapping opens `menu` directly (pick-one control pattern).
  let menuOnTap: Bool?
  /// True while the action behind this button is in flight (e.g. a refresh
  /// reload) — the button spins its SF Symbol for the duration, mirroring
  /// the web-fallback island's `animate-spin` treatment.
  let busy: Bool?
}

struct ChromeSearchSpec: Decodable, Equatable {
  let placeholder: String
  /// Passive status shown collapsed (item count, page indicator).
  let status: String?
  /// 1-based current match + total, when the search is a find-in-document.
  let current: Int?
  let total: Int?
  /// "filter" (folder search: capsule + outer ✕) or "find" (in-document:
  /// ✓-done circle left, nav-chevron capsule right — Apple Notes anatomy).
  let kind: String?
}

/// Top-center breadcrumb island (#615): the current folder's name on a glass
/// capsule; tapping opens a native UIMenu jumping to the library root or any
/// ancestor. With no menu entries (library root) it renders as a passive
/// label.
struct ChromeBreadcrumbSpec: Decodable, Equatable {
  let title: String
  /// Compact ancestor path shown as a second line ("Notesage › Projects").
  let subtitle: String?
  let menu: [ChromeMenuItemSpec]?
}

/// Bottom-center transport for reading an article aloud (#833).
///
/// Native rather than a React island because the primary listening case is a
/// captured article, and those are presented in a SEPARATE native web view
/// that sits above the app's own (#606/ADR 0010) — a React-rendered bar is
/// simply behind it. The chrome overlay is already the one surface that draws
/// above that view, which is why the back button and find button work there.
struct ChromePlayerSpec: Decodable, Equatable {
  let playing: Bool
  /// Already-formatted "3 / 41" — the position is paragraphs, and formatting
  /// it here would duplicate the frontend's locale handling.
  let position: String
  /// Already-formatted "1.5×".
  let rate: String
}

/// The recording island (recordings PRD): a red dot, the elapsed time,
/// pause/resume and stop. Shown in the browser and the Reader alike while a
/// recording runs, in the player's slot — the two never coexist, since the
/// audio session has one owner.
struct ChromeRecorderSpec: Decodable, Equatable {
  /// Already-formatted "02:14".
  let elapsed: String
  let paused: Bool
  /// 0…1 metered level, drawn as a faint bar so a muted mic reads as a flat line.
  let level: Double
  /// Paused by a call and not resumed: the island says so.
  let interrupted: Bool
  /// Already-localised "Paused — call ended".
  let interruptedLabel: String?
}

/// The audio transport: playing a recording back (recordings PRD, phase 3).
///
/// In the same rung as the read-aloud player and the recorder, and for the
/// same reason native: a transcript is read in the Reader, a captured
/// article sits in a web view above the app's own, and only this overlay
/// draws above both.
///
/// The spec carries what the web layer knows — whether it is playing, the
/// speed, the words — and deliberately NOT the position. The island reads
/// that from `AudioPlayer` itself several times a second, the way the
/// recorder's trace reads the meter: pushing a clock across the JS bridge
/// would be a chrome re-declaration every second for something the native
/// side already has, and the bridge is asleep exactly when the lock screen
/// is doing the playing.
struct ChromeAudioSpec: Decodable, Equatable {
  let playing: Bool
  /// The file is being fetched or opened; nothing can be played yet.
  let loading: Bool?
  /// Already-localised line shown in the scrubber's place while `loading`
  /// ("Downloading from iCloud…").
  let status: String?
  /// Already-formatted "1.5×".
  let rate: String
  /// Seconds, as the web layer last heard them. Shown until the native clock
  /// has a file to read — the first frame, and nothing after it.
  let elapsedSecs: Double?
  let durationSecs: Double?
  /// VoiceOver's words, by control (`play`, `pause`, `back`, `forward`,
  /// `speed`, `close`, `position`, `positionValue`, `route`). The frontend
  /// owns the translations.
  let labels: [String: String]?
}

/// A passive line of status in the bottom-centre column — the background
/// image sweep's "Saving 3 of 12 for offline", and whatever joins it.
///
/// Passive is the whole contract: it has no controls, it is never tappable,
/// and its hosting view has `isUserInteractionEnabled = false` so it can
/// never swallow a touch meant for the content or for a control beneath it.
///
/// It is native for the reason every other bottom-centre occupant is: the
/// slot has exactly one owner and that owner is here. As a React island it
/// was drawn by the web layer with no knowledge of the native islands'
/// geometry, so the search pill sat straight on top of it — a "mini
/// notification or pill, I could not tell what it said" (Peter, device,
/// build 60, #995).
struct ChromeStatusSpec: Decodable, Equatable {
  /// Already-localised and already-formatted. The frontend owns wording and
  /// pluralisation; this draws it.
  let label: String
  /// Show the spinner. A status that is merely informational sets this false.
  let busy: Bool?
}

struct ChromeSpec: Decodable, Equatable {
  let topLeft: ChromeItemSpec?
  let topRight: ChromeItemSpec?
  let topCenter: ChromeBreadcrumbSpec?
  let bottomRecorder: ChromeRecorderSpec?
  /// Bottom-trailing action button (the folder view's "+"). Pinned to the
  /// bottom safe area — the keyboard covers it while typing, like Notes'
  /// compose button.
  let bottomRight: ChromeItemSpec?
  let bottomCenter: ChromePlayerSpec?
  /// Playing a recording back. Shares the transport rung with the two above.
  let bottomAudio: ChromeAudioSpec?
  let bottomStatus: ChromeStatusSpec?
  let search: ChromeSearchSpec?
}

/// Live state for the native search island. A plain ObservableObject rather
/// than per-apply rootView swaps: spec updates mutate the model, so the
/// user's in-progress text and expansion state survive re-declarations
/// (which arrive on every match-count change).
final class SearchModel: ObservableObject {
  @Published var kind = "filter"
  @Published var placeholder = "Search"
  @Published var status: String?
  @Published var currentMatch = 0
  @Published var totalMatches = 0
  @Published var expanded = false
  @Published var text = ""
  var emit: ((String, String?) -> Void)?
}

final class ChromeManager {
  static let shared = ChromeManager()
  private var hosts: [String: UIHostingController<AnyView>] = [:]
  private var current: [String: ChromeItemSpec] = [:]
  private var searchHost: UIHostingController<AnyView>?
  private let searchModel = SearchModel()
  private var searchWidthCancellable: AnyCancellable?
  private var searchCollapsedConstraints: [NSLayoutConstraint] = []
  private var searchExpandedConstraints: [NSLayoutConstraint] = []
  private var playerHost: UIHostingController<AnyView>?
  private weak var webView: WKWebView?

  /// Apply a chrome spec. Main thread only.
  func apply(_ spec: ChromeSpec, over webView: WKWebView) {
    self.webView = webView
    // The scrim exists to keep the FLOATING top row legible over scrolling
    // content. A navigation bar draws its own material and its own scroll-edge
    // behaviour, so painting a second gradient band over it is both redundant
    // and visibly darker than the bar iOS would have drawn.
    if NavShellPresenter.shared.isPresenting {
      topScrim?.removeFromSuperview()
      topScrim = nil
    } else {
      installTopScrim(over: webView)
    }
    setCorner("topLeft", item: spec.topLeft, over: webView, leading: true)
    setCorner("topRight", item: spec.topRight, over: webView, leading: false)
    setCorner("bottomRight", item: spec.bottomRight, over: webView, leading: false, top: false)
    setBreadcrumb(spec.topCenter, over: webView)
    // The recorder takes the slot when both are declared: a recording is
    // never silently displaced by a transport for something not playing.
    // Then playback of a recording, then read-aloud. At most one of the three
    // is ever built, which is what lets them share one rung of the column.
    let audio = spec.bottomRecorder == nil ? spec.bottomAudio : nil
    setPlayer(spec.bottomRecorder == nil && audio == nil ? spec.bottomCenter : nil, over: webView)
    setAudio(audio, over: webView)
    setRecorder(spec.bottomRecorder, over: webView)
    setSearch(spec.search, over: webView)
    setStatus(spec.bottomStatus, over: webView)
    layoutBottomColumn()
  }

  // MARK: - The bottom-centre column

  private static let columnInset = ChromeColumnMetrics.inset

  /// Apply the column layout to the live constraints.
  ///
  /// **This is the single owner of the bottom-centre slot, and nothing else
  /// may position anything there.** The stacking ORDER and the arithmetic live
  /// in `ChromeColumn.swift`, which imports no UI framework and is therefore
  /// exercised on macOS by `scripts/check-chrome-column.sh` — the offsets are
  /// the part that has been wrong three times, and they are the part that can
  /// be tested without a device. What is left here is only the wiring.
  private func layoutBottomColumn() {
    // One rung for all three: `apply` guarantees at most one of them exists.
    let transportHost = recorderHost ?? audioHost ?? playerHost
    let audioIsTheTransport = recorderHost == nil && audioHost != nil
    let offsets = bottomColumnOffsets(
      hasSearch: searchHost != nil,
      hasTransport: transportHost != nil,
      hasStatus: statusHost != nil,
      transportHeight: audioIsTheTransport
        ? ChromeColumnMetrics.audioTransportHeight : ChromeColumnMetrics.transportHeight
    )

    if searchHost != nil { searchBottom?.constant = -offsets.search }
    if recorderHost != nil {
      recorderBottom?.constant = -offsets.transport
    } else if audioHost != nil {
      audioBottom?.constant = -offsets.transport
    } else if playerHost != nil {
      playerBottom?.constant = -offsets.transport
    }
    if statusHost != nil { statusBottom?.constant = -offsets.status }
  }

  /// Lift every chrome host back above whatever was just inserted over the
  /// web view.
  ///
  /// `ReportPresenter` puts a second web view directly above the app's, so a
  /// report covers the content — which is the intent — but it would also cover
  /// the back button, and a full-screen report with no way out is not a
  /// reading surface, it is a trap. Ordering is re-asserted rather than
  /// assumed because the chrome hosts were added at various times and their
  /// relative z-order is not something either side should have to track.
  /// The view chrome must live in.
  ///
  /// NOT `webView.superview` any more. Once the navigation stack takes the web
  /// view in, its superview is whichever screen is on top — so an island added
  /// there belongs to one screen: it slides away on a push, hides under a
  /// report, and cannot be re-ordered from here at all, because
  /// `bringSubviewToFront` does nothing for a view that is not a subview. The
  /// stack records the container it was itself inserted into, and that view
  /// outlives every screen. Before the stack exists the two answers are the
  /// same view, which is why nothing needs re-parenting.
  private func chromeContainer(for webView: WKWebView) -> UIView? {
    NavShellPresenter.shared.chromeContainer ?? webView.superview
  }

  /// The topmost view that counts as CONTENT — what an overlay must sit above.
  /// With the stack up that is the navigation controller's view, since the web
  /// view is nested inside it and is no longer a sibling to insert against.
  private func contentLayer(for webView: WKWebView, in container: UIView) -> UIView {
    if let navView = NavShellPresenter.shared.navView, navView.superview === container {
      return navView
    }
    return webView
  }

  func bringChromeToFront() {
    guard let webView, let container = chromeContainer(for: webView) else { return }
    for host in hosts.values {
      container.bringSubviewToFront(host.view)
    }
    if let breadcrumbHost { container.bringSubviewToFront(breadcrumbHost.view) }
    // The player and the recorder are chrome too, and leaving them out of this
    // is why the read-aloud transport vanished the moment a document opened
    // (Peter, 2026-09-07). They used to survive by accident: each was added
    // with `addSubview`, so it sat on top of whatever existed when it was
    // built, and the report web view slid in underneath. The navigation stack
    // broke that — its view is inserted over the web view and is full-screen,
    // so a player built BEFORE the stack presented stayed buried under it,
    // while one built after happened to land on top. That is exactly the
    // "occasionally it appears" the report described.
    if let playerHost { container.bringSubviewToFront(playerHost.view) }
    if let audioHost { container.bringSubviewToFront(audioHost.view) }
    if let recorderHost { container.bringSubviewToFront(recorderHost.view) }
    if let searchHost { container.bringSubviewToFront(searchHost.view) }
    if let statusHost { container.bringSubviewToFront(statusHost.view) }
  }

  private var breadcrumbHost: UIHostingController<AnyView>?
  private var topScrim: UIView?

  /// Soft gradient band behind the top row (Peter's reference): stronger at
  /// the status-bar edge, fading to fully transparent at its lower edge, so
  /// nothing but the corner buttons is opaque and content passes under it
  /// without a visible cut line. Blur is deliberately omitted — a material
  /// here reads as a toolbar, which is exactly what the design avoids.
  private func installTopScrim(over webView: WKWebView) {
    guard let container = chromeContainer(for: webView) else { return }
    if let existing = topScrim, existing.superview != nil {
      container.bringSubviewToFront(existing)
      return
    }
    let scrim = GradientScrimView()
    scrim.isUserInteractionEnabled = false
    scrim.translatesAutoresizingMaskIntoConstraints = false
    // Directly above the webview and below every chrome host, so the
    // buttons and title stay crisp while content fades under the band.
    container.insertSubview(scrim, aboveSubview: contentLayer(for: webView, in: container))
    NSLayoutConstraint.activate([
      scrim.topAnchor.constraint(equalTo: container.topAnchor),
      scrim.leadingAnchor.constraint(equalTo: container.leadingAnchor),
      scrim.trailingAnchor.constraint(equalTo: container.trailingAnchor),
      scrim.bottomAnchor.constraint(
        equalTo: container.safeAreaLayoutGuide.topAnchor, constant: 74),
    ])
    topScrim = scrim
  }

  private func setBreadcrumb(_ spec: ChromeBreadcrumbSpec?, over webView: WKWebView) {
    guard let container = chromeContainer(for: webView) else { return }
    guard let spec else {
      breadcrumbHost?.view.removeFromSuperview()
      breadcrumbHost = nil
      return
    }
    let view = AnyView(GlassBreadcrumb(spec: spec) { [weak self] id in self?.emit(id, value: nil) })
    if let host = breadcrumbHost, host.view.superview != nil {
      // Title/menu change on navigation — swap the root view in place.
      host.rootView = view
      container.bringSubviewToFront(host.view)
      return
    }
    let host = UIHostingController(rootView: view)
    host.view.backgroundColor = .clear
    host.view.translatesAutoresizingMaskIntoConstraints = false
    container.addSubview(host.view)
    // Fixed-frame strip between the two corner buttons (hosting views clip
    // hit-testing to their frame — the corner-button lesson). SwiftUI centers
    // the capsule inside it. NOTE: the strip sits over the top-center of the
    // webview; only non-interactive content (titles) lives under that zone.
    NSLayoutConstraint.activate([
      host.view.topAnchor.constraint(equalTo: container.safeAreaLayoutGuide.topAnchor, constant: 8),
      host.view.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 72),
      host.view.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -72),
      host.view.heightAnchor.constraint(equalToConstant: 46),
    ])
    breadcrumbHost = host
  }

  private func setPlayer(_ spec: ChromePlayerSpec?, over webView: WKWebView) {
    guard let container = chromeContainer(for: webView) else { return }
    guard let spec else {
      playerHost?.view.removeFromSuperview()
      playerHost = nil
      playerBottom = nil
      return
    }
    let view = AnyView(GlassPlayer(spec: spec) { [weak self] id in self?.emit(id, value: nil) })
    if let host = playerHost, host.view.superview != nil {
      // Position and playing state change constantly — swap the root view in
      // place rather than rebuilding the hosting controller, which would drop
      // the capsule's animation and re-run its appear transition each tick.
      host.rootView = view
      // The strip's width comes from the hosting view's intrinsic size, which
      // a root-view swap does NOT recompute: it stayed sized to the initial
      // "…" placeholder and the real "128 / 178" was squeezed back into "…".
      host.view.invalidateIntrinsicContentSize()
      container.bringSubviewToFront(host.view)
      return
    }
    let host = UIHostingController(rootView: view)
    host.view.backgroundColor = .clear
    host.view.translatesAutoresizingMaskIntoConstraints = false
    container.addSubview(host.view)
    // Fixed-frame strip along the bottom safe area. A hosting view clips
    // hit-testing to its own frame, so it must be no taller than the controls
    // or it swallows taps meant for the document beneath (the corner-button
    // lesson, #581).
    // Against the keyboard guide, which rests on the bottom safe area while
    // the keyboard is down — so this is where it has always sat — and tracks
    // the keyboard's top edge when it is up. Every member of the column hangs
    // off the same guide, which is what lets `layoutBottomColumn` stack them.
    let bottom = host.view.bottomAnchor.constraint(
      equalTo: container.keyboardLayoutGuide.topAnchor, constant: -Self.columnInset)
    playerBottom = bottom
    NSLayoutConstraint.activate([
      bottom,
      host.view.centerXAnchor.constraint(equalTo: container.centerXAnchor),
      host.view.heightAnchor.constraint(equalToConstant: Self.transportHeight),
      // Never wider than the screen: a strip that overshoots clips its end
      // buttons and loses the capsule's rounded ends off-screen.
      host.view.widthAnchor.constraint(lessThanOrEqualTo: container.widthAnchor, constant: -24),
    ])
    // Intrinsic width: the hosting view must be allowed to be as wide as its
    // content, or SwiftUI squeezes the position label into a wrap.
    // Below `.required`: the screen-width ceiling above must win when the
    // two disagree, and the labels can now shrink to make that possible.
    host.view.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)
    host.view.setContentHuggingPriority(.defaultHigh, for: .horizontal)
    playerHost = host
  }

  /// Height of the collapsed search island, mirrored from its own constraint
  /// below so the rest of the column can sit clear of it.
  private static let searchIslandHeightValue = ChromeColumnMetrics.searchHeight
  private var searchIslandHeight: CGFloat { Self.searchIslandHeightValue }
  /// Height of the transport islands. The player and the recorder are the
  /// same shape and the same size on purpose (see `GlassRecorder`).
  private static let transportHeight = ChromeColumnMetrics.transportHeight
  private var recorderBottom: NSLayoutConstraint?
  private var recorderHost: UIHostingController<AnyView>?
  private var playerBottom: NSLayoutConstraint?
  private var searchBottom: NSLayoutConstraint?
  private var statusBottom: NSLayoutConstraint?
  private var statusHost: UIHostingController<AnyView>?

  private func setRecorder(_ spec: ChromeRecorderSpec?, over webView: WKWebView) {
    guard let container = chromeContainer(for: webView) else { return }
    guard let spec else {
      recorderHost?.view.removeFromSuperview()
      recorderHost = nil
      recorderBottom = nil
      return
    }
    let view = AnyView(GlassRecorder(spec: spec) { [weak self] id in self?.emit(id, value: nil) })
    if let host = recorderHost, host.view.superview != nil {
      host.rootView = view
      host.view.invalidateIntrinsicContentSize()
      container.bringSubviewToFront(host.view)
      return
    }
    let host = UIHostingController(rootView: view)
    host.view.backgroundColor = .clear
    host.view.translatesAutoresizingMaskIntoConstraints = false
    container.addSubview(host.view)
    // Against the keyboard guide, like the search island: it rests on the
    // bottom safe area with the keyboard down, so nothing moves in the common
    // case, and neither island ends up under a keyboard in the rare one.
    let bottom = host.view.bottomAnchor.constraint(
      equalTo: container.keyboardLayoutGuide.topAnchor, constant: -Self.columnInset)
    recorderBottom = bottom
    NSLayoutConstraint.activate([
      bottom,
      host.view.centerXAnchor.constraint(equalTo: container.centerXAnchor),
      host.view.heightAnchor.constraint(equalToConstant: Self.transportHeight),
      host.view.widthAnchor.constraint(lessThanOrEqualTo: container.widthAnchor, constant: -24),
    ])
    host.view.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)
    host.view.setContentHuggingPriority(.defaultHigh, for: .horizontal)
    recorderHost = host
  }

  private var audioBottom: NSLayoutConstraint?
  private var audioHost: UIHostingController<AnyView>?

  /// The audio transport. Built like the recorder's host, at its own height.
  private func setAudio(_ spec: ChromeAudioSpec?, over webView: WKWebView) {
    guard let container = chromeContainer(for: webView) else { return }
    guard let spec else {
      audioHost?.view.removeFromSuperview()
      audioHost = nil
      audioBottom = nil
      return
    }
    let view = AnyView(
      GlassAudioPlayer(spec: spec) { [weak self] id in self?.emit(id, value: nil) })
    if let host = audioHost, host.view.superview != nil {
      // Swapped in place, like the other transports: the island's clock and
      // an in-progress scrub are view STATE, and survive a new root view only
      // because the hosting controller does.
      host.rootView = view
      host.view.invalidateIntrinsicContentSize()
      container.bringSubviewToFront(host.view)
      return
    }
    let host = UIHostingController(rootView: view)
    host.view.backgroundColor = .clear
    host.view.translatesAutoresizingMaskIntoConstraints = false
    container.addSubview(host.view)
    let bottom = host.view.bottomAnchor.constraint(
      equalTo: container.keyboardLayoutGuide.topAnchor, constant: -Self.columnInset)
    audioBottom = bottom
    NSLayoutConstraint.activate([
      bottom,
      host.view.centerXAnchor.constraint(equalTo: container.centerXAnchor),
      host.view.heightAnchor.constraint(
        equalToConstant: ChromeColumnMetrics.audioTransportHeight),
      host.view.widthAnchor.constraint(lessThanOrEqualTo: container.widthAnchor, constant: -24),
    ])
    host.view.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)
    host.view.setContentHuggingPriority(.defaultHigh, for: .horizontal)
    audioHost = host
  }

  /// The search island's place in the column, remembered so
  /// `layoutBottomColumn` can move it. A helper rather than an inline
  /// constraint because it is built inside an `activate([...])` literal.
  private func searchBottomConstraint(
    host: UIHostingController<AnyView>, container: UIView
  ) -> NSLayoutConstraint {
    // keyboardLayoutGuide rests on the bottom safe area when the keyboard
    // is down and tracks its top edge when up — native keyboard avoidance,
    // no JS bridge involved.
    let bottom = host.view.bottomAnchor.constraint(
      equalTo: container.keyboardLayoutGuide.topAnchor, constant: -Self.columnInset)
    searchBottom = bottom
    return bottom
  }

  /// Height of the passive status pill.
  private static let statusHeight: CGFloat = 34

  private func setStatus(_ spec: ChromeStatusSpec?, over webView: WKWebView) {
    guard let container = chromeContainer(for: webView) else { return }
    guard let spec else {
      statusHost?.view.removeFromSuperview()
      statusHost = nil
      statusBottom = nil
      return
    }
    let view = AnyView(GlassStatus(spec: spec))
    if let host = statusHost, host.view.superview != nil {
      // The label changes on every swept document — swap the root view in
      // place so the pill does not re-run its appear transition each tick.
      host.rootView = view
      host.view.invalidateIntrinsicContentSize()
      container.bringSubviewToFront(host.view)
      return
    }
    let host = UIHostingController(rootView: view)
    host.view.backgroundColor = .clear
    host.view.translatesAutoresizingMaskIntoConstraints = false
    // THE point of a passive pill: a hosting view clips hit-testing to its
    // own frame and does NOT pass touches through its empty regions (#586's
    // dead create button was exactly this). A status line that ate a tap
    // would be strictly worse than no status line, so it takes none.
    host.view.isUserInteractionEnabled = false
    container.addSubview(host.view)
    let bottom = host.view.bottomAnchor.constraint(
      equalTo: container.keyboardLayoutGuide.topAnchor, constant: -Self.columnInset)
    statusBottom = bottom
    NSLayoutConstraint.activate([
      bottom,
      host.view.centerXAnchor.constraint(equalTo: container.centerXAnchor),
      host.view.heightAnchor.constraint(equalToConstant: Self.statusHeight),
      host.view.widthAnchor.constraint(lessThanOrEqualTo: container.widthAnchor, constant: -24),
    ])
    host.view.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)
    host.view.setContentHuggingPriority(.defaultHigh, for: .horizontal)
    statusHost = host
  }

  private func setSearch(_ spec: ChromeSearchSpec?, over webView: WKWebView) {
    guard let container = chromeContainer(for: webView) else { return }
    guard let spec else {
      searchHost?.view.removeFromSuperview()
      searchHost = nil
      searchBottom = nil
      searchWidthCancellable = nil
      searchCollapsedConstraints = []
      searchExpandedConstraints = []
      searchModel.expanded = false
      searchModel.text = ""
      return
    }
    searchModel.kind = spec.kind ?? "filter"
    searchModel.placeholder = spec.placeholder
    searchModel.status = spec.status
    searchModel.currentMatch = spec.current ?? 0
    searchModel.totalMatches = spec.total ?? 0
    searchModel.emit = { [weak self] id, value in self?.emit(id, value: value) }
    if let host = searchHost, host.view.superview != nil {
      container.bringSubviewToFront(host.view)
      return
    }
    let host = UIHostingController(rootView: AnyView(GlassSearchIsland(model: searchModel)))
    host.view.backgroundColor = .clear
    host.view.translatesAutoresizingMaskIntoConstraints = false
    container.addSubview(host.view)
    // Fixed-height host (intrinsic sizing does not reliably grow the hosting
    // view when the SwiftUI content expands, and UIKit clips hit-testing to
    // the FRAME — the expanded bar drew full-width while only the
    // collapsed-pill strip stayed tappable).
    //
    // WIDTH IS STATE-DRIVEN, not static full-width: the hosting view does
    // NOT pass touches through its empty regions (the earlier comment
    // claiming it does was never verified) — a full-width collapsed host
    // silently swallowed every tap aimed at the bottom-right "+" beneath it
    // (#586's dead create button). Collapsed: a centered 260pt strip that
    // hugs the pill and leaves both bottom corners tappable. Expanded:
    // full-width for the text field + nav controls, when the corner buttons
    // are behind the keyboard anyway.
    NSLayoutConstraint.activate([
      // keyboardLayoutGuide rests on the bottom safe area when the keyboard
      // is down and tracks its top edge when up — native keyboard avoidance,
      // no JS bridge involved.
      searchBottomConstraint(host: host, container: container),
      host.view.heightAnchor.constraint(equalToConstant: Self.searchIslandHeightValue),
    ])
    searchCollapsedConstraints = [
      host.view.centerXAnchor.constraint(equalTo: container.centerXAnchor),
      host.view.widthAnchor.constraint(equalToConstant: 260),
    ]
    searchExpandedConstraints = [
      host.view.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 12),
      host.view.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -12),
    ]
    NSLayoutConstraint.activate(searchCollapsedConstraints)
    // Settle the initial frame WITHOUT animation — and skip the publisher's
    // immediate first fire below — otherwise the island animates from its
    // default zero frame at the top-left corner on every (re)install (the
    // jumpy flight Peter saw when closing a document).
    UIView.performWithoutAnimation { container.layoutIfNeeded() }
    searchWidthCancellable = searchModel.$expanded
      .removeDuplicates()
      .dropFirst()
      .sink { [weak self, weak container] expanded in
        guard let self, let container else { return }
        let resize = {
          NSLayoutConstraint.deactivate(
            expanded ? self.searchCollapsedConstraints : self.searchExpandedConstraints)
          NSLayoutConstraint.activate(
            expanded ? self.searchExpandedConstraints : self.searchCollapsedConstraints)
          UIView.animate(withDuration: 0.25) { container.layoutIfNeeded() }
        }
        if expanded {
          resize()
        } else {
          // Collapsing: let the expanded content fade out FIRST, in place.
          // The field capsule fills the container and the ✕ rides its
          // trailing edge, so shrinking the container while that content is
          // still visible drags the ✕ inward across the screen — the button
          // appeared to fly to the middle before vanishing (Peter,
          // 2026-08-13). The delay matches SEARCH_FADE below.
          DispatchQueue.main.asyncAfter(deadline: .now() + SEARCH_FADE, execute: resize)
        }
      }
    searchHost = host
  }

  private func setCorner(
    _ key: String, item: ChromeItemSpec?, over webView: WKWebView, leading: Bool,
    top: Bool = true
  ) {
    guard let container = chromeContainer(for: webView) else { return }
    guard let item else {
      hosts[key]?.view.removeFromSuperview()
      hosts[key] = nil
      current[key] = nil
      return
    }
    if current[key] == item, hosts[key]?.view.superview != nil { return }
    current[key] = item

    let button = GlassChromeButton(item: item) { [weak self] id in
      self?.emit(id, value: nil)
    }
    if let host = hosts[key] {
      host.rootView = AnyView(button)
      container.bringSubviewToFront(host.view)
      return
    }
    let host = UIHostingController(rootView: AnyView(button))
    host.view.backgroundColor = .clear
    host.view.translatesAutoresizingMaskIntoConstraints = false
    container.addSubview(host.view)
    let guide = container.safeAreaLayoutGuide
    NSLayoutConstraint.activate([
      top
        ? host.view.topAnchor.constraint(equalTo: guide.topAnchor, constant: 8)
        : host.view.bottomAnchor.constraint(equalTo: guide.bottomAnchor, constant: -10),
      leading
        ? host.view.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 12)
        : host.view.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -12),
      host.view.widthAnchor.constraint(equalToConstant: 46),
      host.view.heightAnchor.constraint(equalToConstant: 46),
    ])
    hosts[key] = host
  }

  private func emit(_ id: String, value: String? = nil) {
    // The value is user-typed text — route it through JSON so quotes,
    // backslashes and emoji can't break out of the JS string literal.
    var detail: [String: String] = ["id": id]
    if let value { detail["value"] = value }
    guard let data = try? JSONSerialization.data(withJSONObject: detail),
      let json = String(data: data, encoding: .utf8)
    else { return }
    webView?.evaluateJavaScript(
      "window.dispatchEvent(new CustomEvent('notesage:chrome',{detail:\(json)}))"
    )
  }
}

/// A single circular Liquid Glass icon button. On iOS 26 this is the real
/// material with the real interaction physics — swell, illumination,
/// interruptible springs — all from the system. When the spec carries a
/// menu, this renders as `Menu(primaryAction:)`: tap fires the button's own
/// id, holding presents the native UIMenu (Files' back-button pattern).
struct GlassChromeButton: View {
  let item: ChromeItemSpec
  let emit: (String) -> Void
  // Continuous rotation while `item.busy` is true — mirrors the web
  // fallback's `animate-spin` (CSS keeps spinning until the state flips).
  // Manual rotation rather than `.symbolEffect(.rotate)` keeps this working
  // on the iOS 16 deployment target instead of gating on iOS 17+.
  @State private var spinning = false

  private var label: some View {
    Image(systemName: item.icon)
      .font(.system(size: 15, weight: .medium))
      // 36pt label + the glass style's own padding lands on the ~40pt
      // circle native bars use (measured against the Files reference).
      .frame(width: 36, height: 36)
      .rotationEffect(.degrees(spinning ? 360 : 0))
      .animation(
        spinning
          ? .linear(duration: 0.8).repeatForever(autoreverses: false)
          : .default,
        value: spinning
      )
      .onAppear { spinning = item.busy == true }
      .onChange(of: item.busy) { busy in spinning = busy == true }
  }

  @ViewBuilder
  private func menuRows(_ menu: [ChromeMenuItemSpec]) -> some View {
    ForEach(menu, id: \.id) { entry in
      if entry.sectionBreak == true {
        Divider()
      }
      if let selected = entry.selected {
        // Selection row: Toggle inside a Menu renders as a native checkmark
        // row. The EMIT lives in the binding's setter — UIMenu rows never
        // deliver SwiftUI tap gestures, so an .onTapGesture here silently
        // does nothing (the shipped bug: sort/view picks were inert).
        Toggle(isOn: Binding(get: { selected }, set: { _ in emit(entry.id) })) {
          if let icon = entry.icon {
            Label(entry.title, systemImage: icon)
          } else {
            Text(entry.title)
          }
        }
      } else {
        // ACTION row — same Toggle-binding emit as the selection row above,
        // and for the same reason.
        //
        // A `Button` here looked obviously right and was inert: Move and
        // Update from source shipped in build 28 with a menu that OPENED and
        // rows that did nothing when tapped. The comment above already said
        // UIMenu rows never deliver SwiftUI tap gestures — the selection rows
        // were fixed for it, the action rows were never exercised, so the
        // broken path survived because nothing used it.
        //
        // `isOn: false` renders a plain row with no checkmark; the emit lives
        // in the binding's setter, which is the only delivery that works.
        Toggle(isOn: Binding(get: { false }, set: { _ in emit(entry.id) })) {
          if let icon = entry.icon {
            Label(entry.title, systemImage: icon)
          } else {
            Text(entry.title)
          }
        }
      }
    }
  }

  var body: some View {
    Group {
      if let menu = item.menu, !menu.isEmpty, item.menuOnTap == true {
        Menu {
          menuRows(menu)
        } label: {
          label
        }
        .modifier(GlassCircle())
      } else if let menu = item.menu, !menu.isEmpty {
        Menu {
          menuRows(menu)
        } label: {
          label
        } primaryAction: {
          emit(item.id)
        }
        .modifier(GlassCircle())
      } else {
        Button(action: { emit(item.id) }) { label }
          .modifier(GlassCircle())
      }
    }
  }
}

/// The top-center breadcrumb capsule (#615). Tap opens the ancestor UIMenu
/// (root first); at the library root (no menu) it is a passive label. Long
/// titles middle-truncate; the container strip already reserves clearance
/// from both corner buttons.
struct GlassBreadcrumb: View {
  let spec: ChromeBreadcrumbSpec
  let emit: (String) -> Void

  private var label: some View {
    HStack(spacing: 5) {
      VStack(spacing: 0) {
        Text(spec.title)
          .font(.subheadline.weight(.semibold))
          .lineLimit(1)
          .truncationMode(.middle)
        if let subtitle = spec.subtitle, !subtitle.isEmpty {
          Text(subtitle)
            .font(.caption2)
            .opacity(0.55)
            .lineLimit(1)
            .truncationMode(.middle)
        }
      }
      if !(spec.menu ?? []).isEmpty {
        // The ONLY affordance: a small tinted circle holding the chevron.
        // The title itself sits bare on the band — no capsule, no border,
        // no material (Peter's reference screenshot).
        Image(systemName: "chevron.down")
          .font(.caption2.weight(.bold))
          .frame(width: 22, height: 22)
          .background(Color.primary.opacity(0.14), in: Circle())
      }
    }
    .padding(.horizontal, 6)
    .frame(height: 40)
  }

  var body: some View {
    if let menu = spec.menu, !menu.isEmpty {
      Menu {
        ForEach(menu, id: \.id) { entry in
          Button {
            emit(entry.id)
          } label: {
            if let icon = entry.icon {
              Label(entry.title, systemImage: icon)
            } else {
              Text(entry.title)
            }
          }
        }
      } label: {
        label
      }
      // Plain button style: no glass capsule, no bordered shape — the
      // chevron circle is the affordance.
      .buttonStyle(.plain)
    } else {
      label
    }
  }
}

/// Real glass capsule on iOS 26; bordered capsule before that.
struct GlassCapsuleButton: ViewModifier {
  func body(content: Content) -> some View {
    if #available(iOS 26.0, *) {
      content
        .buttonStyle(.glass)
        .buttonBorderShape(.capsule)
    } else {
      content
        .buttonStyle(.bordered)
        .clipShape(Capsule())
    }
  }
}

/// Real glass on iOS 26; bordered circle before that.
struct GlassCircle: ViewModifier {
  func body(content: Content) -> some View {
    if #available(iOS 26.0, *) {
      content
        .buttonStyle(.glass)
        .buttonBorderShape(.circle)
    } else {
      content
        .buttonStyle(.bordered)
        .clipShape(Circle())
    }
  }
}


/// The bottom-center search island: collapsed it's a glass capsule with the
/// magnifier + passive status; expanded it's a text field with match
/// navigation. Pinned above the keyboard by the layout guide — expansion,
/// focus, and springs are all system behavior.
struct GlassSearchIsland: View {
  @ObservedObject var model: SearchModel
  @FocusState private var focused: Bool

  var body: some View {
    // Both states stay MOUNTED (ZStack + opacity/allowsHitTesting) rather
    // than an animated if/else branch swap: swapping the tree left the
    // hosting view's hit-testing stuck on the removed branch — the expanded
    // bar rendered but every control in it (field included) was untappable.
    ZStack {
      collapsedPill
        .opacity(model.expanded ? 0 : 1)
        .allowsHitTesting(!model.expanded)
      expandedField
        .opacity(model.expanded ? 1 : 0)
        .allowsHitTesting(model.expanded)
    }
    // A short LINEAR fade, not the old 0.35 s spring: the container's width
    // animation is choreographed around it (see the `expanded` sink), and a
    // spring's long tail left the expanded content visible — and therefore
    // re-laying out — well into the collapse.
    .animation(.easeOut(duration: SEARCH_FADE), value: model.expanded)
    // Dismissing the keyboard (a tap outside the field) should put the island
    // back too — an expanded bar with no keyboard and nothing typed is just
    // stranded chrome (Peter, 2026-08-13).
    //
    // ONLY when the field is empty: losing focus with a live query is the
    // user tapping away to READ the filtered list, and collapsing there would
    // discard their filter and leave a filtered listing with no visible
    // reason for being filtered. `model.expanded` guards re-entry, since
    // `endSearch` itself drops focus.
    .onChange(of: focused) { isFocused in
      guard !isFocused, model.expanded, model.text.isEmpty else { return }
      endSearch()
    }
  }

  private var collapsedPill: some View {
    HStack {
      Spacer(minLength: 0)
      collapsedButton
      Spacer(minLength: 0)
    }
  }

  private var collapsedButton: some View {
    Button {
      model.expanded = true
      model.emit?("search-open", nil)
      DispatchQueue.main.async { focused = true }
    } label: {
      HStack(spacing: 6) {
        Image(systemName: "magnifyingglass").font(.system(size: 13, weight: .medium))
        if let status = model.status, !status.isEmpty {
          Text(status).font(.footnote)
        }
      }
      .padding(.horizontal, 14)
      .frame(height: 36)
    }
    .modifier(GlassCapsule())
  }

  private func endSearch() {
    model.text = ""
    model.expanded = false
    focused = false
    model.emit?("search-query", "")
    model.emit?("search-close", nil)
  }

  /// The shared field capsule: magnifier, text, counter (find mode), and the
  /// ⊗ clear that appears once there is text.
  private var fieldCapsule: some View {
    HStack(spacing: 8) {
      Image(systemName: "magnifyingglass")
        .font(.system(size: 15, weight: .medium))
        .foregroundStyle(.secondary)
      TextField(model.placeholder, text: $model.text)
        .focused($focused)
        .textFieldStyle(.plain)
        .autocorrectionDisabled()
        .textInputAutocapitalization(.never)
        .submitLabel(.search)
        .onChange(of: model.text) { value in
          model.emit?("search-query", value)
        }
      if model.kind == "find", model.totalMatches > 0 {
        Text("\(model.currentMatch)/\(model.totalMatches)")
          .font(.subheadline.monospacedDigit())
          .foregroundStyle(.secondary)
      }
      if !model.text.isEmpty {
        Button {
          model.text = ""
          // onChange fires the empty query; keep focus for a new search.
        } label: {
          Image(systemName: "xmark.circle.fill")
            .font(.system(size: 16))
            .foregroundStyle(.secondary)
        }
        .buttonStyle(.plain)
      }
    }
    .padding(.horizontal, 14)
    .frame(height: 46)
    .frame(maxWidth: .infinity)
    .modifier(GlassCapsuleSurface())
  }

  /// Folder search (Apple Notes list-search anatomy): field capsule + a
  /// separate circular ✕ glass button.
  /// In-document find (Notes note-search anatomy): ✓-done prominent circle
  /// on the LEFT, field capsule, and the ∧∨ nav pair in its own capsule.
  private var expandedField: some View {
    HStack(spacing: 10) {
      if model.kind == "find" {
        Button(action: endSearch) {
          Image(systemName: "checkmark")
            .font(.system(size: 15, weight: .semibold))
            .frame(width: 40, height: 40)
        }
        .modifier(GlassCircleProminent())

        fieldCapsule

        HStack(spacing: 0) {
          Button { model.emit?("search-prev", nil) } label: {
            Image(systemName: "chevron.up")
              .font(.system(size: 15, weight: .medium))
              .frame(width: 36, height: 40)
          }
          .buttonStyle(.plain)
          .disabled(model.totalMatches == 0)
          Button { model.emit?("search-next", nil) } label: {
            Image(systemName: "chevron.down")
              .font(.system(size: 15, weight: .medium))
              .frame(width: 36, height: 40)
          }
          .buttonStyle(.plain)
          .disabled(model.totalMatches == 0)
        }
        .padding(.horizontal, 4)
        .modifier(GlassCapsuleSurface())
      } else {
        fieldCapsule

        Button(action: endSearch) {
          Image(systemName: "xmark")
            .font(.system(size: 15, weight: .semibold))
            .frame(width: 40, height: 40)
        }
        .modifier(GlassCircle())
      }
    }
    .frame(maxWidth: .infinity)
  }
}

/// How long the search island's two states cross-fade. The container's width
/// animation waits this long before collapsing, so the expanded content is
/// already invisible by the time it would start sliding.
let SEARCH_FADE: Double = 0.14

/// Glass capsule for a tappable pill (button styles).
struct GlassCapsule: ViewModifier {
  func body(content: Content) -> some View {
    if #available(iOS 26.0, *) {
      content.buttonStyle(.glass).buttonBorderShape(.capsule)
    } else {
      content.buttonStyle(.bordered).clipShape(Capsule())
    }
  }
}

/// Prominent (tinted) glass circle — the find bar's ✓ done button.
struct GlassCircleProminent: ViewModifier {
  func body(content: Content) -> some View {
    if #available(iOS 26.0, *) {
      content.buttonStyle(.glassProminent).buttonBorderShape(.circle)
    } else {
      content.buttonStyle(.borderedProminent).clipShape(Circle())
    }
  }
}

/// Transport controls for reading aloud (#833).
///
/// Five controls and a position readout, sized for one-handed use while
/// walking — which is the case the whole feature exists for. Position is shown
/// in PARAGRAPHS, not minutes: `AVSpeechSynthesizer` gives no reliable
/// duration up front, and a wrong clock is worse than an honest count.
/// The system's own output-route chooser, wrapped for SwiftUI.
///
/// There was no way to choose where listening came out (Peter, build 52: "I
/// cannot select to play it in the phone and the phone's loudspeaker in the
/// earphones. Like I can in other audio playback applications"). iOS routes
/// to the most recently connected device and nothing in the app offered a
/// say, so a car that had ever paired kept the audio whether or not the
/// listener was in it.
///
/// `AVRoutePickerView` is the control every other audio app uses for this —
/// it raises the system sheet listing iPhone, headphones, Bluetooth and
/// AirPlay, and it needs no permission and no route logic of our own. Only
/// the playback island gets one: a recording's route is an INPUT question,
/// and the two islands never coexist anyway.
struct RoutePickerButton: UIViewRepresentable {
  func makeUIView(context: Context) -> AVRoutePickerView {
    let view = AVRoutePickerView()
    // Match the island's glyphs rather than the system default blue, which
    // is the one chromatic colour the palette does not allow.
    view.tintColor = .label
    view.activeTintColor = .label
    // The button draws its own AirPlay glyph; the frame is what makes it a
    // 46pt target like its neighbours.
    view.prioritizesVideoDevices = false
    return view
  }

  func updateUIView(_ uiView: AVRoutePickerView, context: Context) {}
}

struct GlassPlayer: View {
  let spec: ChromePlayerSpec
  let emit: (String) -> Void

  var body: some View {
    // Spacing 8 and 48/56pt targets, up from 2 and 44/48: on Peter's phone the
    // first cut was "so close" that a thumb landed on the neighbour. The
    // capsule grows a little; the article behind it is not what a listener is
    // looking at.
    // The ISLAND is the glass surface — the same Liquid Glass the corner
    // buttons and the search island wear — with plain glyphs on it. Peter's
    // first note read as "make each button glass"; he meant the capsule that
    // hosts them: "a bit transparent background and the same colours as the
    // other buttons". `.interactive()` on the effect is what keeps the inner
    // buttons tappable — a non-interactive glass surface wrapping controls
    // swallowed their taps in the search island. Verified by tapping
    // skip-forward on the simulator and watching the position advance.
    // Budget: 402pt (iPhone 17 Pro) minus 24pt margins. Five circles at
    // 46/54 plus the two labels and 6pt gaps came to ~340pt; the first cut at
    // 52/60 with 10pt gaps was ~412pt and clipped both end buttons. The route
    // picker adds a 40pt target and its own gap, so the spacing drops to 5
    // and the position label's floor to 56 to pay for it — ~380pt, still
    // inside 378 only because the label can shrink. Worth a look on the
    // narrowest phone.
    HStack(spacing: 5) {
      button("player-back", system: "backward.fill")
      button("player-toggle", system: spec.playing ? "pause.fill" : "play.fill", large: true)
      button("player-forward", system: "forward.fill")
      // `.lineLimit(1)` + `.fixedSize()`: without them SwiftUI wrapped
      // "6 / 178" onto two lines inside the fixed-height host and showed
      // "6" over "…" — which read as a mystery control, not a position.
      // `minimumScaleFactor` instead of `fixedSize`: on a 375pt phone with a
      // "128 / 3400" label the fixed budget could not be met, and two
      // `.required` constraints then break arbitrarily. Letting the label
      // shrink a little keeps it on one line AND inside the screen.
      Text(spec.position)
        .font(.footnote.monospacedDigit())
        .foregroundStyle(.secondary)
        .lineLimit(1)
        .minimumScaleFactor(0.75)
        // A floor so the capsule does not re-lay out every paragraph as the
        // digits change width; wide enough for "128 / 178" at full size.
        .frame(minWidth: 56)
        .padding(.horizontal, 2)
      Button { emit("player-rate") } label: {
        Text(spec.rate)
          .font(.footnote.weight(.semibold).monospacedDigit())
          .lineLimit(1)
          .minimumScaleFactor(0.75)
          .frame(minWidth: 46, minHeight: 46)
      }
      .buttonStyle(.plain)
      // Where the sound comes out. Sized to the other circles so the row
      // still reads as one set of controls.
      RoutePickerButton()
        .frame(width: 40, height: 46)
      button("player-stop", system: "stop.fill")
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 5)
    .foregroundStyle(.primary)
    .modifier(GlassIslandSurface())
  }

  private func button(_ id: String, system: String, large: Bool = false) -> some View {
    Button { emit(id) } label: {
      Image(systemName: system)
        .font(large ? .title2 : .title3)
        .frame(width: large ? 54 : 46, height: large ? 54 : 46)
    }
    .buttonStyle(.plain)
  }
}

/// Red dot · elapsed · pause/resume · stop, with a faint level bar under the
/// time. Nothing of ours on the lock screen while recording: iOS's own red
/// microphone indicator is the affordance there.
/// The passive status pill — a spinner and a line of text, nothing else.
///
/// Deliberately the quietest surface in the app: it appears while background
/// work runs and disappears when it finishes. No controls, nothing to
/// dismiss, and the library stays entirely usable, which is the point of
/// doing the work in the background at all. It exists because silence is
/// worse than a whisper: without it, a user who shares an article and opens
/// the app straight away watches a document change under them — the thumbnail
/// redraws, the file grows — with no explanation.
///
/// Smaller type and secondary colour than the transports, because it is not a
/// control and must not read as one.
struct GlassStatus: View {
  let spec: ChromeStatusSpec

  var body: some View {
    HStack(spacing: 7) {
      if spec.busy ?? true {
        ProgressView()
          .controlSize(.mini)
      }
      Text(spec.label)
        .font(.footnote)
        .foregroundStyle(.secondary)
        .lineLimit(1)
        .minimumScaleFactor(0.8)
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 6)
    .modifier(GlassIslandSurface())
    // One VoiceOver element reading the whole pill, announced politely
    // rather than interrupting: it is information, not an interruption.
    .accessibilityElement(children: .combine)
    .accessibilityLabel(spec.label)
    .accessibilityAddTraits(.updatesFrequently)
  }
}

struct GlassRecorder: View {
  let spec: ChromeRecorderSpec
  let emit: (String) -> Void

  var body: some View {
    // Same metrics as `GlassPlayer`: spacing 6, a large 54pt primary and 46pt
    // secondaries, the same padding and the same glass. Recording and
    // listening are the same kind of thing to a thumb, so they are the same
    // shape and the same size (Peter, 2026-09-05).
    HStack(spacing: 6) {
      Circle()
        .fill(Color.red)
        .frame(width: 10, height: 10)
        .opacity(spec.paused ? 0.35 : 1)
        .padding(.leading, 6)
      Text(spec.interrupted && spec.paused ? (spec.interruptedLabel ?? spec.elapsed) : spec.elapsed)
        .font(.footnote.monospacedDigit())
        .foregroundStyle(.secondary)
        .lineLimit(1)
        .minimumScaleFactor(0.75)
        // A floor, like the player's position label, so the capsule does not
        // re-lay out every second as the digits change width.
        .frame(minWidth: 52)
      RecordingWave(paused: spec.paused)
      button("rec-toggle", system: spec.paused ? "record.circle" : "pause.fill", large: true)
      button("rec-stop", system: "stop.fill")
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 5)
    .foregroundStyle(.primary)
    .modifier(GlassIslandSurface())
  }

  private func button(_ id: String, system: String, large: Bool = false) -> some View {
    Button { emit(id) } label: {
      Image(systemName: system)
        .font(large ? .title2 : .title3)
        .frame(width: large ? 54 : 46, height: large ? 54 : 46)
    }
    .buttonStyle(.plain)
  }
}

/// The audio transport: a recording being played back.
///
/// Two rows on the same glass as the other transports. Above, the elapsed
/// time, a scrubber and the total; below, back 15 s, play/pause, forward
/// 15 s, speed, the output-route chooser and close. The controls are the
/// player's sizes and spacing, so a thumb that knows one island knows this
/// one.
///
/// The scrubber IS the playback trace: the whole recording drawn as the same
/// 2pt marks with 3pt gaps the recorder's live trace uses, the played part
/// brighter than the rest. Quiet stretches read as a dotted line and a
/// phrase as distinct strokes, so the picture is also a map of where the
/// talking is. Until the marks have been read (or for a file that will not
/// give them up) it is a plain dotted line, which is still a scrubber.
struct GlassAudioPlayer: View {
  let spec: ChromeAudioSpec
  let emit: (String) -> Void
  // `@StateObject`, for the reason `RecordingWave` gives: the hosting
  // controller's root view is reassigned on every chrome push, and the timer
  // has to belong to the view's lifetime rather than to each `init`.
  @StateObject private var clock = AudioClock()
  /// Where a finger is holding the scrubber, 0…1; nil when nobody is.
  @State private var scrubbing: Double? = nil

  private var loading: Bool { spec.loading == true }

  private var duration: Double {
    clock.duration > 0 ? clock.duration : (spec.durationSecs ?? 0)
  }

  private var position: Double {
    if let scrubbing { return scrubbing * duration }
    return clock.duration > 0 ? clock.position : (spec.elapsedSecs ?? 0)
  }

  /// Falls back to the KEY, never to English: a visible `forward` is a bug
  /// report, where a silently English label in a Swedish app is the thing
  /// nobody notices for three builds (#989).
  private func label(_ key: String) -> String {
    spec.labels?[key] ?? key
  }

  private var positionValue: String {
    let template = spec.labels?["positionValue"] ?? "{elapsed} / {total}"
    return
      template
      .replacingOccurrences(of: "{elapsed}", with: AudioClock.text(position))
      .replacingOccurrences(of: "{total}", with: AudioClock.text(duration))
  }

  var body: some View {
    VStack(spacing: 0) {
      topRow
        .frame(height: 30)
      controls
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 5)
    .foregroundStyle(.primary)
    .modifier(GlassIslandSurface())
    .onAppear { clock.start() }
    .onDisappear { clock.stop() }
  }

  @ViewBuilder
  private var topRow: some View {
    if loading {
      // Nothing to scrub yet. Say what is happening instead: a file coming
      // down from iCloud can take a minute, and silence reads as broken.
      Text(spec.status ?? "")
        .font(.footnote)
        .foregroundStyle(.secondary)
        .lineLimit(1)
        .minimumScaleFactor(0.75)
        .frame(minWidth: 220)
    } else {
      HStack(spacing: 6) {
        timeLabel(AudioClock.text(position))
        AudioScrubber(
          fraction: duration > 0 ? position / duration : 0,
          trace: clock.trace,
          onScrub: { fraction in scrubbing = fraction },
          onCommit: { fraction in commitScrub(fraction) }
        )
        // One adjustable element: VoiceOver reads the position and swipes
        // up or down to move by the same 15 s the buttons do.
        .accessibilityElement()
        .accessibilityLabel(label("position"))
        .accessibilityValue(positionValue)
        .accessibilityAdjustableAction { direction in
          switch direction {
          case .increment: emit("audio-forward")
          case .decrement: emit("audio-back")
          @unknown default: break
          }
        }
        timeLabel(AudioClock.text(duration))
      }
    }
  }

  /// Sought NATIVELY, not through the web layer. The position is the native
  /// player's own fact, the lock screen's scrubber already moves it without
  /// asking anyone, and a round trip through JavaScript would let the mark
  /// snap back to the old place for a frame before the answer arrived. The
  /// player reports the new position itself, so the web mirror follows.
  private func commitScrub(_ fraction: Double) {
    AudioPlayer.shared.seek(to: fraction * duration)
    clock.sample()
    scrubbing = nil
  }

  private func timeLabel(_ text: String) -> some View {
    Text(text)
      .font(.footnote.monospacedDigit())
      .foregroundStyle(.secondary)
      .lineLimit(1)
      .minimumScaleFactor(0.75)
      // A floor, so the row does not re-lay out as the digits change width.
      .frame(minWidth: 44)
      // The scrubber's value says both times; three elements saying the same
      // thing is three swipes to get past it.
      .accessibilityHidden(true)
  }

  private var controls: some View {
    HStack(spacing: 6) {
      button("audio-back", system: "gobackward.15", label: label("back"))
        .disabled(loading)
      if loading {
        ProgressView()
          .frame(width: 54, height: 54)
          .accessibilityLabel(spec.status ?? "")
      } else {
        button(
          "audio-toggle", system: spec.playing ? "pause.fill" : "play.fill",
          label: label(spec.playing ? "pause" : "play"), large: true)
      }
      button("audio-forward", system: "goforward.15", label: label("forward"))
        .disabled(loading)
      Button {
        emit("audio-rate")
      } label: {
        Text(spec.rate)
          .font(.footnote.weight(.semibold).monospacedDigit())
          .lineLimit(1)
          .minimumScaleFactor(0.75)
          .frame(minWidth: 46, minHeight: 46)
      }
      .buttonStyle(.plain)
      .accessibilityLabel(label("speed"))
      .accessibilityValue(spec.rate)
      RoutePickerButton()
        .frame(width: 40, height: 46)
        .accessibilityLabel(label("route"))
      button("audio-close", system: "xmark", label: label("close"))
    }
  }

  private func button(_ id: String, system: String, label: String, large: Bool = false)
    -> some View
  {
    Button {
      emit(id)
    } label: {
      Image(systemName: system)
        .font(large ? .title2 : .title3)
        .frame(width: large ? 54 : 46, height: large ? 54 : 46)
    }
    .buttonStyle(.plain)
    .accessibilityLabel(label)
  }
}

/// The whole recording as a row of marks, and the surface a finger drags.
///
/// Its own view so the gesture's arithmetic sits beside the drawing it
/// belongs to. It reports where the finger is and where it let go; what a
/// position MEANS is the island's.
struct AudioScrubber: View {
  /// 0…1 of the recording already played.
  let fraction: Double
  /// Loudness marks, 0…1, any count; empty until they have been read.
  let trace: [CGFloat]
  let onScrub: (Double) -> Void
  let onCommit: (Double) -> Void

  private static let barWidth: CGFloat = 2
  private static let barGap: CGFloat = 3
  private static let height: CGFloat = 22

  static func barCount(width: CGFloat) -> Int {
    max(1, Int((width + barGap) / (barWidth + barGap)))
  }

  static func fraction(at x: CGFloat, width: CGFloat) -> Double {
    guard width > 0 else { return 0 }
    return Double(min(1, max(0, x / width)))
  }

  /// A floor equal to the width, so silence is a row of round dots rather
  /// than a gap — the same rule as the recorder's trace.
  private func barHeight(_ index: Int, of count: Int) -> CGFloat {
    guard !trace.isEmpty, count > 0 else { return AudioScrubber.barWidth }
    let source = min(trace.count - 1, index * trace.count / count)
    return max(AudioScrubber.barWidth, trace[source] * AudioScrubber.height)
  }

  var body: some View {
    GeometryReader { geo in
      let count = AudioScrubber.barCount(width: geo.size.width)
      let played = Int((min(1, max(0, fraction)) * Double(count)).rounded())
      HStack(alignment: .center, spacing: AudioScrubber.barGap) {
        ForEach(0..<count, id: \.self) { index in
          Capsule()
            .fill(Color.primary.opacity(index < played ? 0.85 : 0.28))
            .frame(width: AudioScrubber.barWidth, height: barHeight(index, of: count))
        }
      }
      .frame(width: geo.size.width, height: geo.size.height, alignment: .center)
      // The whole strip is the target, not the two-point marks in it.
      .contentShape(Rectangle())
      .gesture(
        DragGesture(minimumDistance: 0)
          .onChanged { value in
            onScrub(AudioScrubber.fraction(at: value.location.x, width: geo.size.width))
          }
          .onEnded { value in
            onCommit(AudioScrubber.fraction(at: value.location.x, width: geo.size.width))
          }
      )
    }
    .frame(
      minWidth: 90, idealWidth: 190, maxWidth: .infinity,
      minHeight: AudioScrubber.height, maxHeight: AudioScrubber.height)
  }
}

/// The island's clock: where the native player is, read several times a
/// second while the island is on screen.
///
/// Polled rather than pushed, like `WaveMeter`. The player's position is a
/// property that is always right; an event per frame would be the bridge
/// traffic this island exists to avoid.
final class AudioClock: ObservableObject {
  @Published private(set) var position: Double = 0
  @Published private(set) var duration: Double = 0
  @Published private(set) var trace: [CGFloat] = []
  private var timer: Timer?

  /// On the main run loop in `.common` mode, named rather than inherited —
  /// see `WaveMeter.start` for both reasons.
  func start() {
    guard timer == nil else { return }
    sample()
    let t = Timer(timeInterval: 0.25, repeats: true) { [weak self] _ in
      self?.sample()
    }
    RunLoop.main.add(t, forMode: .common)
    timer = t
  }

  func stop() {
    timer?.invalidate()
    timer = nil
  }

  /// Published only on a real change: every assignment redraws the island.
  func sample() {
    let now = AudioPlayer.shared.snapshot()
    if now.duration != duration { duration = now.duration }
    if abs(now.position - position) >= 0.05 { position = now.position }
    let marks = AudioPlayer.shared.trace.map { CGFloat($0) }
    if marks != trace { trace = marks }
  }

  /// "02:14", or "1:02:14" past the hour — the recorder island's format.
  static func text(_ seconds: Double) -> String {
    let total = seconds.isFinite ? max(0, Int(seconds)) : 0
    let hours = total / 3600
    let minutes = (total % 3600) / 60
    let secs = total % 60
    return hours > 0
      ? String(format: "%d:%02d:%02d", hours, minutes, secs)
      : String(format: "%02d:%02d", minutes, secs)
  }

  deinit { timer?.invalidate() }
}

/// The loudness trace: newest sample at the RIGHT, older ones marching left,
/// the way Voice Memos draws a recording in progress.
///
/// It replaces a single bar showing the instantaneous level, which was fed
/// from the recorder's once-a-second tick — at that rate a level bar barely
/// moves, so there was nothing to read and nothing that looked alive (Peter,
/// device, build 51: "during recording I don't get the progress line
/// displayed").
///
/// Sampled HERE, natively, ten times a second. Pushing that across the JS
/// bridge would be 20 messages a second for decoration, and the bridge is
/// asleep with the screen locked while the recorder is still running.
struct RecordingWave: View {
  let paused: Bool
  private static let height: CGFloat = 22
  // `@StateObject`, so the meter and its timer belong to the VIEW'S LIFETIME
  // rather than to each `init`. The island's hosting controller has its
  // `rootView` reassigned on every chrome push — which is at least once a
  // second while recording, because the elapsed time is part of the spec —
  // and a timer stored as a plain `let` would be rebuilt every one of those,
  // with the old subscription's teardown left to chance. Stacked timers would
  // show as a trace that speeds up the longer you record.
  @StateObject private var meter = WaveMeter()

  var body: some View {
    // Matched to the PLAYBACK trace, which is the one Peter compared it
    // against side by side (build 53). Two things made them look unrelated.
    //
    // The gap: at 1.5pt marks with 1.5pt gaps the marks touch, so the trace
    // drew as one continuous envelope. Playback separates them, so a quiet
    // stretch reads as a dotted line and a phrase reads as distinct strokes.
    // 2pt marks with 3pt gaps is that proportion.
    //
    // And the sample rate: 20 Hz over a 1.7-second window meant neighbouring
    // marks are nearly the same value, which is what smooths the shape into
    // an envelope. Playback draws a whole recording, where adjacent marks
    // differ. Sampling at 10 Hz over 20 marks — two seconds — gives the same
    // kind of variation between neighbours.
    HStack(alignment: .center, spacing: 3) {
      ForEach(Array(meter.samples.enumerated()), id: \.offset) { _, level in
        Capsule()
          .fill(Color.primary.opacity(paused ? 0.25 : 0.6))
          // A floor equal to the width, so silence is a row of round DOTS
          // rather than a gap or a dash — the trace should read as "running,
          // and quiet", not as "stopped", and that is exactly how the
          // playback trace draws its quiet stretches.
          .frame(width: 2, height: max(2, level * Self.height))
      }
    }
    // Trailing, so a half-filled history hugs the right edge and the newest
    // sample is always in the same place — and so that when the strip is
    // narrower than its samples, what falls off is the OLDEST end.
    //
    // `maxWidth`, not `width`: the restyled island is about 310pt of content
    // against the ~230pt it replaced, and the hosting view caps it at
    // `container.widthAnchor - 24`. An iPhone SE at 351pt still fits, but an
    // iPad Slide Over at ~320pt does not, and with a fixed width the shortfall
    // is taken out of the elapsed time and the two buttons — the parts that
    // are function rather than decoration. Yielding here, with a negative
    // layout priority so this is the FIRST thing asked to shrink, keeps the
    // controls whole and simply draws fewer marks.
    .frame(maxWidth: 104, minHeight: Self.height, maxHeight: Self.height, alignment: .trailing)
    .clipped()
    .layoutPriority(-1)
    // Keyed on `paused`: SwiftUI cancels and restarts this when it changes,
    // so a paused recording stops sampling entirely instead of waking twenty
    // times a second to do nothing.
    .task(id: paused) { paused ? meter.stop() : meter.start() }
    .onDisappear { meter.stop() }
  }
}

/// Owns the trace's samples and the timer that fills them.
///
/// A class, held by `@StateObject`, because the thing that must survive the
/// island being reconstructed is the TIMER, not just the samples.
final class WaveMeter: ObservableObject {
  /// How many bars fit the strip. Older samples fall off the left.
  private static let capacity = 20
  @Published private(set) var samples: [CGFloat] = []
  private var timer: Timer?

  /// The run loop is named, not inherited. `Timer.scheduledTimer` attaches
  /// to whatever thread's run loop is current AT THE CALL SITE, and
  /// SwiftUI's `.task` closure is `@Sendable () async -> Void` — its
  /// execution context is not part of the type, so scheduling that way would
  /// rest the timer's thread on an inference rather than on a rule. On a
  /// cooperative-pool worker, whose run loop is not spinning, it would
  /// simply never fire: no crash, no log, an empty `samples` array and a
  /// flat trace — which is EXACTLY the symptom this view was written to fix
  /// (Peter, build 51: "during recording I don't get the progress line
  /// displayed"). Naming `RunLoop.main` also keeps `currentLevel()`, and so
  /// `AVAudioRecorder.updateMeters()`, on the one thread the recorder's own
  /// 1 Hz tick already calls it from.
  ///
  /// `.common` rather than `.default`: articles stay readable while
  /// recording, and a default-mode timer stops dead for the whole of a
  /// scroll gesture — the trace would freeze exactly while someone reads.
  func start() {
    guard timer == nil else { return }
    let t = Timer(timeInterval: 0.1, repeats: true) { [weak self] _ in
      dispatchPrecondition(condition: .onQueue(.main))
      guard let self else { return }
      self.samples.append(CGFloat(Recorder.shared.currentLevel()))
      if self.samples.count > Self.capacity {
        self.samples.removeFirst(self.samples.count - Self.capacity)
      }
    }
    RunLoop.main.add(t, forMode: .common)
    timer = t
  }

  func stop() {
    timer?.invalidate()
    timer = nil
  }

  deinit { timer?.invalidate() }
}

/// The player island's surface: real Liquid Glass on iOS 26 — the same
/// material the corner buttons and search island are made of — and the
/// bordered-look fallback (`Color.primary.opacity(0.14)`, as the corner
/// buttons' pre-26 style renders) before that.
struct GlassIslandSurface: ViewModifier {
  func body(content: Content) -> some View {
    if #available(iOS 26.0, *) {
      GlassEffectContainer {
        content.glassEffect(.regular.interactive(), in: Capsule())
      }
    } else {
      content.background {
        Capsule()
          .fill(Color.primary.opacity(0.14))
          .overlay(Capsule().strokeBorder(Color.primary.opacity(0.10), lineWidth: 0.5))
      }
    }
  }
}

/// Glass surface for a non-button container (the expanded field).
/// NOTE: deliberately NOT glassEffect — a glass surface WRAPPING interactive
/// controls swallowed every tap inside it (iOS 26 renders the effect on its
/// own layer); material background keeps normal hit-testing.
struct GlassCapsuleSurface: ViewModifier {
  func body(content: Content) -> some View {
    content.background(.ultraThinMaterial, in: Capsule())
  }
}
