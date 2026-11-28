// AudioPlayer.swift — play a recording back on the phone.
//
// The third occupant of the audio session, beside `SpeechPlayer` (read-aloud)
// and `Recorder`. Like both of them it is a singleton, because the session,
// the remote-command centre and the now-playing info centre are process-wide.
//
// What it plays is a FILE in the library — a recording bundle's `audio.m4a`
// or `audio.wav`, or any lone audio file — so three things differ from
// read-aloud:
//
//  1. The position is real seconds. The lock screen gets an honest scrubber,
//     the skip commands are ±15 s rather than previous/next paragraph, and the
//     playback rate is the player's own (`enableRate`), not a re-spoken
//     utterance.
//  2. The file may not be HERE. A recording made on the Mac reaches the phone
//     as an iCloud placeholder until something asks for its bytes, so the load
//     starts the download and waits for it on a worker queue — never on the
//     main thread, which a coordinated read of an evicted file would block for
//     as long as the download takes.
//  3. Nothing about it lives in JavaScript. The web layer keeps a mirror for
//     its islands and remembers the position; with the screen locked it is
//     asleep, and everything here keeps working without it.
//
// Ownership of the session goes through `AudioSessionArbiter`, under the same
// two rules as speech: the hand-over happens on the MAIN thread, and the
// refusal that matters is the gate (`claim` throwing), not an earlier look at
// the recorder's state.

import AVFoundation
import Foundation
import MediaPlayer
import os.log

final class AudioPlayer: NSObject, AVAudioPlayerDelegate {
    static let shared = AudioPlayer()
    private static let logger = OSLog(subsystem: "com.notesage.app", category: "playback")

    /// File work — the download wait, opening the file, reading the trace —
    /// runs here. Serial, so a second start's work never overlaps the first's;
    /// the first notices it has been superseded within one poll and returns.
    private static let work = DispatchQueue(label: "com.notesage.playback", qos: .userInitiated)

    /// How long to wait for iCloud before saying the download failed. Long,
    /// because an hour of audio over a poor connection takes minutes and the
    /// user can stop the wait from the island at any time.
    private static let downloadTimeout: TimeInterval = 600
    private static let downloadPoll: TimeInterval = 0.5

    /// What the scrubber and the lock screen skip by.
    static let skipInterval: Double = 15
    /// `AVAudioPlayer.rate` accepts 0.5…2.0.
    static let minRate: Float = 0.5
    static let maxRate: Float = 2.0
    /// How many marks the island's trace is computed at; it resamples to fit.
    static let traceBars = 64

    enum Phase: String { case idle, loading, downloading, ready }

    enum PlayerError: Error {
        case recordingInProgress
        case notFound
        case downloadFailed
        case unplayable(String)
        /// A newer start (or a stop) replaced this one while it was loading.
        case superseded

        /// The code the frontend maps to a message. Plain words, because the
        /// alternative is a raw `NSError` description in a toast.
        var code: String {
            switch self {
            case .recordingInProgress: return "recording-in-progress"
            case .notFound: return "not-found"
            case .downloadFailed: return "download-failed"
            case .unplayable: return "unplayable"
            case .superseded: return "superseded"
            }
        }
    }

    /// What the island's clock reads, several times a second.
    struct Snapshot {
        let position: Double
        let duration: Double
        let playing: Bool
    }

    // Main-thread state, like `SpeechPlayer`'s.
    private(set) var phase: Phase = .idle
    private(set) var relPath: String?
    /// Loudness marks for the whole file, 0…1, or empty until they are read.
    private(set) var trace: [Float] = []
    private var player: AVAudioPlayer?
    private var playing = false
    private var title = ""
    private var subtitle: String?
    private var rate: Float = 1
    /// The library root, while it is being accessed for the open file. A
    /// picked (security-scoped) library must stay open for as long as the
    /// player reads from it; the app's own container needs nothing.
    private var scopedRoot: URL?
    private var tick: Timer?
    private var commandTargets: [(MPRemoteCommand, Any)] = []
    private var observersInstalled = false
    private var publishedNowPlaying = false
    /// Was audio actually running when an interruption began? Only then may
    /// its end resume — the same rule as `SpeechPlayer`.
    private var interruptedWhilePlaying = false

    /// Bumped by every start and every stop, so work that returns late can
    /// tell it has been replaced. Read from the worker queue, hence the lock.
    private let generationLock = NSLock()
    private var generation = 0

    /// Native → JS: `notesage:audio` events. Set by the plugin.
    var onEvent: (([String: Any]) -> Void)?

    // MARK: - Control (main thread)

    /// Load `rel` and play it from `startSecs`.
    ///
    /// Returns as soon as the load has been accepted; everything after that —
    /// `downloading`, `playing`, `error` — arrives as an event, because a file
    /// that has to come down from iCloud first can take minutes and nothing
    /// should hold a bridge call open for that long.
    func start(relPath rel: String, title: String, subtitle: String?, startSecs: Double, rate: Float) {
        dispatchPrecondition(condition: .onQueue(.main))
        // One player, one file: whatever was playing is over.
        teardown(reason: "replaced", endedAt: nil)
        let attempt = bumpGeneration()
        relPath = rel
        self.title = title
        self.subtitle = subtitle
        self.rate = AudioPlayer.clampRate(rate)
        phase = .loading
        emit("loading")
        AudioPlayer.work.async {
            let prepared = self.prepare(rel, attempt: attempt)
            DispatchQueue.main.async {
                self.adopt(prepared, attempt: attempt, startSecs: startSecs)
            }
        }
    }

    func pause() {
        dispatchPrecondition(condition: .onQueue(.main))
        guard let player, phase == .ready else { return }
        player.pause()
        playing = false
        updateNowPlaying()
        emit("paused")
    }

    func resume() {
        dispatchPrecondition(condition: .onQueue(.main))
        guard let player, phase == .ready, !playing else { return }
        // Re-claimed every time: an interruption deactivates the session
        // without telling the arbiter, and a recording may have started since.
        guard activateSession() else {
            // Refused: a recording holds the session. Let go of the file
            // rather than sit paused on something that cannot be resumed —
            // the frontend closes its transport on `error`, and a player
            // still loaded behind it would be one nothing could reach.
            fail(PlayerError.recordingInProgress)
            return
        }
        // At the very end there is nothing left to play; start over, which is
        // what Play on a finished item means everywhere else.
        if player.duration - player.currentTime < 0.25 { player.currentTime = 0 }
        player.rate = rate
        guard player.play() else {
            fail(PlayerError.unplayable("play() returned false"))
            return
        }
        playing = true
        updateNowPlaying()
        emit("playing")
    }

    /// Stop and let go of everything. `reason` rides the `finished` event:
    /// `stopped` (the user), `yielded` (the app gave the session to speech or
    /// to a recording), `replaced` (another file was started).
    func stop(reason: String) {
        dispatchPrecondition(condition: .onQueue(.main))
        teardown(reason: reason, endedAt: nil)
    }

    func seek(to seconds: Double) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard let player, phase == .ready else { return }
        player.currentTime = AudioPlayer.clampPosition(seconds, duration: player.duration)
        updateNowPlaying()
        emit("tick")
    }

    func skip(by delta: Double) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard let player, phase == .ready else { return }
        seek(to: player.currentTime + delta)
    }

    func setRate(_ newRate: Float) {
        dispatchPrecondition(condition: .onQueue(.main))
        rate = AudioPlayer.clampRate(newRate)
        guard let player, phase == .ready else { return }
        // Only while audible: assigning a rate to a paused `AVAudioPlayer`
        // is harmless, but the now-playing rate must stay 0 while paused or
        // the lock screen's clock runs on without sound.
        if playing { player.rate = rate }
        updateNowPlaying()
        emit(playing ? "playing" : "paused")
    }

    func snapshot() -> Snapshot {
        Snapshot(
            position: player?.currentTime ?? 0, duration: player?.duration ?? 0, playing: playing)
    }

    func stateDictionary() -> [String: Any] {
        var state = eventBody("state")
        state["status"] = phase.rawValue
        return state
    }

    // MARK: - Pure helpers

    static func clampRate(_ rate: Float) -> Float {
        guard rate.isFinite, rate > 0 else { return 1 }
        return min(max(rate, minRate), maxRate)
    }

    static func clampPosition(_ seconds: Double, duration: Double) -> Double {
        guard seconds.isFinite, duration > 0 else { return 0 }
        return min(max(0, seconds), duration)
    }

    /// Where a remembered position should resume. One that is at (or within a
    /// second of) the end starts over: resuming there would play a blip and
    /// stop, which reads as "it does not work".
    static func resumePosition(_ seconds: Double, duration: Double) -> Double {
        let clamped = clampPosition(seconds, duration: duration)
        return duration - clamped < 1 ? 0 : clamped
    }

    /// Scale raw loudness to 0…1 against the file's own loudest mark, lifted
    /// so that ordinary speech is visibly taller than room tone.
    static func normalizeTrace(_ raw: [Float]) -> [Float] {
        guard let loudest = raw.max(), loudest > 0 else { return raw.map { _ in 0 } }
        return raw.map { value in
            let ratio = max(0, value) / loudest
            return Float(pow(Double(ratio), 0.6))
        }
    }

    // MARK: - Loading (worker queue)

    private struct Prepared {
        let player: AVAudioPlayer
        let url: URL
        /// Non-nil when security-scoped access was started and is now owed a
        /// matching stop by whoever holds this value.
        let scopedRoot: URL?
    }

    private enum Availability { case here, needsDownload, failed, missing }

    /// Whether the bytes are on this device.
    ///
    /// A FRESH `URL` on every call: resource values are cached per URL
    /// object, so polling the same one would report "not downloaded" for
    /// ever, however long the download had been finished.
    private static func availability(of path: String) -> Availability {
        let url = URL(fileURLWithPath: path)
        let values = try? url.resourceValues(forKeys: [
            .ubiquitousItemDownloadingStatusKey, .ubiquitousItemDownloadingErrorKey,
        ])
        if values?.ubiquitousItemDownloadingError != nil { return .failed }
        if let status = values?.ubiquitousItemDownloadingStatus {
            // `.downloaded` is a local copy that is merely not the newest;
            // audio is written once, so it is the recording all the same.
            return status == .notDownloaded ? .needsDownload : .here
        }
        // No status: not a synced item, or the question could not be asked.
        if FileManager.default.fileExists(atPath: path) { return .here }
        // Older systems leave an evicted file as a `.name.icloud` stub.
        let name = url.lastPathComponent
        let stub = url.deletingLastPathComponent().appendingPathComponent(".\(name).icloud")
        return FileManager.default.fileExists(atPath: stub.path) ? .needsDownload : .missing
    }

    private func prepare(_ rel: String, attempt: Int) -> Result<Prepared, Error> {
        let root: URL
        do { root = try LibraryAccess.resolveRoot() } catch { return .failure(error) }
        let scoped = root.startAccessingSecurityScopedResource()
        var keepScope = false
        defer { if scoped && !keepScope { root.stopAccessingSecurityScopedResource() } }
        let url = root.appendingPathComponent(rel)

        switch AudioPlayer.availability(of: url.path) {
        case .missing:
            return .failure(PlayerError.notFound)
        case .failed:
            return .failure(PlayerError.downloadFailed)
        case .here:
            break
        case .needsDownload:
            do {
                try FileManager.default.startDownloadingUbiquitousItem(at: url)
            } catch {
                os_log(
                    "download could not start: %{public}@", log: AudioPlayer.logger,
                    type: .error, String(describing: error))
                return .failure(PlayerError.downloadFailed)
            }
            DispatchQueue.main.async { self.noteDownloading(attempt) }
            let deadline = Date().addingTimeInterval(AudioPlayer.downloadTimeout)
            var arrived = false
            while Date() < deadline {
                guard isCurrent(attempt) else { return .failure(PlayerError.superseded) }
                Thread.sleep(forTimeInterval: AudioPlayer.downloadPoll)
                let now = AudioPlayer.availability(of: url.path)
                if now == .here {
                    arrived = true
                    break
                }
                if now == .failed { return .failure(PlayerError.downloadFailed) }
            }
            guard arrived else { return .failure(PlayerError.downloadFailed) }
        }
        guard isCurrent(attempt) else { return .failure(PlayerError.superseded) }

        do {
            let opened = try AVAudioPlayer(contentsOf: url)
            opened.enableRate = true
            guard opened.duration > 0 else {
                return .failure(PlayerError.unplayable("the file holds no audio"))
            }
            keepScope = true
            return .success(Prepared(player: opened, url: url, scopedRoot: scoped ? root : nil))
        } catch {
            os_log(
                "could not open %{public}@: %{public}@", log: AudioPlayer.logger, type: .error,
                url.lastPathComponent, String(describing: error))
            return .failure(PlayerError.unplayable(String(describing: error)))
        }
    }

    /// One short window per mark, read by seeking — an hour of AAC is decoded
    /// for about three seconds of audio in total, not for an hour of it.
    private static func readTrace(url: URL, bars: Int) -> [Float] {
        guard bars > 0, let file = try? AVAudioFile(forReading: url) else { return [] }
        let total = file.length
        guard total > 0 else { return [] }
        let window: AVAudioFrameCount = 2048
        guard let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: window)
        else { return [] }
        var raw: [Float] = []
        raw.reserveCapacity(bars)
        for bar in 0..<bars {
            let centre = Double(total) * (Double(bar) + 0.5) / Double(bars)
            let position = AVAudioFramePosition(centre)
            file.framePosition = min(max(0, position), max(0, total - 1))
            buffer.frameLength = 0
            do {
                try file.read(into: buffer, frameCount: window)
            } catch {
                raw.append(0)
                continue
            }
            let count = Int(buffer.frameLength)
            guard count > 0, let channels = buffer.floatChannelData else {
                raw.append(0)
                continue
            }
            let samples = channels[0]
            var sum: Float = 0
            for index in 0..<count {
                let sample = samples[index]
                sum += sample * sample
            }
            raw.append((sum / Float(count)).squareRoot())
        }
        return normalizeTrace(raw)
    }

    // MARK: - Adopting a loaded file (main thread)

    private func noteDownloading(_ attempt: Int) {
        guard isCurrent(attempt), phase == .loading else { return }
        phase = .downloading
        emit("downloading")
    }

    private func adopt(_ prepared: Result<Prepared, Error>, attempt: Int, startSecs: Double) {
        guard isCurrent(attempt) else {
            // Replaced or stopped while loading: nothing to show, but the
            // scope this attempt opened is still owed its stop.
            if case .success(let late) = prepared {
                late.scopedRoot?.stopAccessingSecurityScopedResource()
            }
            return
        }
        switch prepared {
        case .failure(let error):
            fail(error)
        case .success(let ready):
            // The hand-over, on the main thread: stopping speech is
            // main-thread work, exactly as it is for the recorder.
            AudioSessionArbiter.shared.yieldSpeechForPlayback()
            // The gate. A recording may have begun while the file loaded.
            guard activateSession() else {
                ready.scopedRoot?.stopAccessingSecurityScopedResource()
                fail(PlayerError.recordingInProgress)
                return
            }
            let opened = ready.player
            opened.delegate = self
            opened.currentTime = AudioPlayer.resumePosition(startSecs, duration: opened.duration)
            opened.prepareToPlay()
            opened.rate = rate
            guard opened.play() else {
                ready.scopedRoot?.stopAccessingSecurityScopedResource()
                AudioSessionArbiter.shared.release(.player)
                fail(PlayerError.unplayable("play() returned false"))
                return
            }
            player = opened
            scopedRoot = ready.scopedRoot
            playing = true
            phase = .ready
            installObservers()
            registerRemoteCommands()
            startTick()
            updateNowPlaying()
            emit("playing")
            // The trace is decoration and must never delay the first sound.
            let url = ready.url
            AudioPlayer.work.async {
                let marks = AudioPlayer.readTrace(url: url, bars: AudioPlayer.traceBars)
                DispatchQueue.main.async {
                    guard self.isCurrent(attempt) else { return }
                    self.trace = marks
                }
            }
        }
    }

    private func fail(_ error: Error) {
        let code = (error as? PlayerError)?.code ?? String(describing: error)
        os_log("playback failed: %{public}@", log: AudioPlayer.logger, type: .error, code)
        // The event names the file, so it has to go out before the state does.
        emitError(code)
        teardown(reason: nil, endedAt: nil)
    }

    /// Let go of everything this player holds. `reason` nil means say nothing
    /// (a failure has already been reported as `error`).
    private func teardown(reason: String?, endedAt: Double?) {
        let wasLive = phase != .idle
        var body = eventBody("finished")
        if let endedAt { body["positionSecs"] = endedAt }
        // Cancels a load still in flight.
        bumpGeneration()
        player?.delegate = nil
        player?.stop()
        player = nil
        playing = false
        stopTick()
        removeRemoteCommands()
        if publishedNowPlaying {
            publishedNowPlaying = false
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            MPNowPlayingInfoCenter.default().playbackState = .stopped
        }
        // Through the arbiter, and only if this player still holds the
        // session: a late stop must not deactivate one a recording took over.
        AudioSessionArbiter.shared.release(.player)
        scopedRoot?.stopAccessingSecurityScopedResource()
        scopedRoot = nil
        trace = []
        interruptedWhilePlaying = false
        phase = .idle
        relPath = nil
        if wasLive, let reason {
            body["reason"] = reason
            body["playing"] = false
            onEvent?(body)
        }
    }

    /// Claim the session for playback; `false` means a recording holds it and
    /// nothing may be played.
    private func activateSession() -> Bool {
        do {
            // `.spokenAudio`: a recording is speech, so it should pause for a
            // navigation prompt rather than be ducked under it.
            try AudioSessionArbiter.shared.claim(
                .player, category: .playback, mode: .spokenAudio, options: [])
            return true
        } catch {
            os_log(
                "playback refused the session: %{public}@", log: AudioPlayer.logger,
                type: .info, String(describing: error))
            return false
        }
    }

    // MARK: - Generation

    @discardableResult
    private func bumpGeneration() -> Int {
        generationLock.lock()
        defer { generationLock.unlock() }
        generation += 1
        return generation
    }

    private func isCurrent(_ attempt: Int) -> Bool {
        generationLock.lock()
        defer { generationLock.unlock() }
        return generation == attempt
    }

    // MARK: - Events

    private func eventBody(_ name: String) -> [String: Any] {
        [
            "event": name,
            "relPath": relPath ?? "",
            "positionSecs": player?.currentTime ?? 0,
            "durationSecs": player?.duration ?? 0,
            "rate": Double(rate),
            "playing": playing,
        ]
    }

    private func emit(_ name: String) {
        onEvent?(eventBody(name))
    }

    private func emitError(_ message: String) {
        var body = eventBody("error")
        body["message"] = message
        body["playing"] = false
        onEvent?(body)
    }

    // MARK: - Tick

    /// Once a second, for the web layer's mirror. The island reads the player
    /// directly and the lock screen counts on its own, so this is only what
    /// keeps the remembered position and the row's ring current.
    private func startTick() {
        stopTick()
        let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in
            guard let self, self.playing else { return }
            self.emit("tick")
        }
        // `.common`: a default-mode timer stops for the whole of a scroll.
        RunLoop.main.add(timer, forMode: .common)
        tick = timer
    }

    private func stopTick() {
        tick?.invalidate()
        tick = nil
    }

    // MARK: - Lock screen and Control Center

    /// Published on transitions only — start, pause, resume, seek, rate — the
    /// way the system expects: given a rate and an elapsed-time anchor, the
    /// lock screen counts on its own.
    private func updateNowPlaying() {
        guard let player else { return }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: title,
            MPMediaItemPropertyPlaybackDuration: player.duration,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: player.currentTime,
            // 0 while paused, or the lock screen's clock runs on in silence.
            MPNowPlayingInfoPropertyPlaybackRate: playing ? Double(rate) : 0.0,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: Double(rate),
            MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
        ]
        if let subtitle, !subtitle.isEmpty { info[MPMediaItemPropertyArtist] = subtitle }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        // After the info, which is the documented order (see `SpeechPlayer`).
        MPNowPlayingInfoCenter.default().playbackState = playing ? .playing : .paused
        publishedNowPlaying = true
    }

    /// Play, pause, ±15 s and the scrubber.
    ///
    /// Every handler checks that playback OWNS the session before acting.
    /// Targets accumulate on the shared command centre, and a past bug had a
    /// lock-screen Play during a recording reach the speech player; these are
    /// also removed by token on stop, so they can never answer for anyone
    /// else and never remove anyone else's.
    private func registerRemoteCommands() {
        guard commandTargets.isEmpty else { return }
        let centre = MPRemoteCommandCenter.shared()
        addTarget(centre.playCommand) { player, _ in player.resume() }
        addTarget(centre.pauseCommand) { player, _ in player.pause() }
        addTarget(centre.togglePlayPauseCommand) { player, _ in
            if player.playing { player.pause() } else { player.resume() }
        }
        centre.skipForwardCommand.preferredIntervals = [NSNumber(value: AudioPlayer.skipInterval)]
        addTarget(centre.skipForwardCommand) { player, _ in
            player.skip(by: AudioPlayer.skipInterval)
        }
        centre.skipBackwardCommand.preferredIntervals = [NSNumber(value: AudioPlayer.skipInterval)]
        addTarget(centre.skipBackwardCommand) { player, _ in
            player.skip(by: -AudioPlayer.skipInterval)
        }
        addTarget(centre.changePlaybackPositionCommand) { player, event in
            guard let change = event as? MPChangePlaybackPositionCommandEvent else { return }
            player.seek(to: change.positionTime)
        }
    }

    private func addTarget(
        _ command: MPRemoteCommand,
        _ action: @escaping (AudioPlayer, MPRemoteCommandEvent) -> Void
    ) {
        command.isEnabled = true
        let token = command.addTarget { [weak self] event in
            guard let self, AudioSessionArbiter.shared.owner == .player else {
                return .noActionableNowPlayingItem
            }
            DispatchQueue.main.async { action(self, event) }
            return .success
        }
        commandTargets.append((command, token))
    }

    private func removeRemoteCommands() {
        for (command, token) in commandTargets {
            command.removeTarget(token)
        }
        commandTargets = []
    }

    // MARK: - Interruptions and routes

    private func installObservers() {
        guard !observersInstalled else { return }
        observersInstalled = true
        let center = NotificationCenter.default
        center.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(), queue: .main
        ) { [weak self] note in
            // Installed once and never removed, like the other two owners',
            // so it must stay silent unless a file is actually loaded.
            guard let self, self.phase == .ready,
                let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                let type = AVAudioSession.InterruptionType(rawValue: raw)
            else { return }
            switch type {
            case .began:
                // A call or Siri. The system has already silenced the player;
                // follow it, and remember whether there was sound to return to.
                self.interruptedWhilePlaying = self.playing
                self.pause()
            case .ended:
                let raw = note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
                let resumable = AVAudioSession.InterruptionOptions(rawValue: raw)
                    .contains(.shouldResume)
                if resumable, self.interruptedWhilePlaying { self.resume() }
                self.interruptedWhilePlaying = false
            @unknown default:
                break
            }
        }
        center.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: AVAudioSession.sharedInstance(), queue: .main
        ) { [weak self] note in
            guard let self, self.phase == .ready, self.playing,
                let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
                let reason = AVAudioSession.RouteChangeReason(rawValue: raw),
                reason == .oldDeviceUnavailable
            else { return }
            // Headphones unplugged: a meeting must not carry on out of the
            // phone's speaker in whatever room this is.
            self.pause()
        }
        center.addObserver(
            forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main
        ) { [weak self] _ in
            guard let self, self.phase != .idle else { return }
            // The media daemon restarted: the player object is dead.
            self.teardown(reason: "stopped", endedAt: nil)
        }
    }

    // MARK: AVAudioPlayerDelegate

    func audioPlayerDidFinishPlaying(_ finished: AVAudioPlayer, successfully flag: Bool) {
        DispatchQueue.main.async {
            // A player that was replaced can still report its end.
            guard finished === self.player else { return }
            // `currentTime` reads 0 once a file has finished, so the end is
            // named explicitly: the frontend starts the next listen from the
            // top only when it is told the whole file was played.
            self.teardown(reason: "ended", endedAt: finished.duration)
        }
    }

    func audioPlayerDecodeErrorDidOccur(_ failed: AVAudioPlayer, error: Error?) {
        DispatchQueue.main.async {
            guard failed === self.player else { return }
            os_log(
                "decode error: %{public}@", log: AudioPlayer.logger, type: .error,
                String(describing: error))
            self.fail(PlayerError.unplayable(String(describing: error)))
        }
    }
}
