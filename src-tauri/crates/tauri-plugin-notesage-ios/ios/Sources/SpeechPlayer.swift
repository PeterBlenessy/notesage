// SpeechPlayer.swift — read a saved article aloud (#833).
//
// A PLAYER, not a fire-and-forget utterance. The motivating case is listening
// while walking or driving, which means it has to survive backgrounding and a
// locked screen, and be controllable without unlocking the phone.
//
// Three pieces make that true, and all three are required:
//
//  1. `AVAudioSession` in `.playback` — without it iOS silences the synthesiser
//     the moment the screen locks, and the feature only works while you are
//     already looking at it, which is the opposite of the point.
//  2. `MPRemoteCommandCenter` — the lock screen and Control Centre controls.
//  3. `MPNowPlayingInfoCenter` — the title and progress on the lock screen.
//
// Text is split into PARAGRAPH utterances rather than queued as one blob. That
// is what makes skip-by-paragraph possible, and it is also what makes resume
// meaningful: a paragraph index is a stable position that survives the app
// being killed, whereas a character offset into a single utterance does not
// survive anything.

import AVFoundation
import MediaPlayer
import NaturalLanguage
import os.log

/// Paragraphs shorter than this are headings, list items and handles — the
/// noise that misleads whole-document language detection.
private let MIN_VOTING_PARAGRAPH_CHARS = 80
/// Bounds the cost on a long article; the verdict is settled long before this.
private let MAX_VOTING_PARAGRAPHS = 60

@objc public final class SpeechPlayer: NSObject {
    @objc public static let shared = SpeechPlayer()

    private let synth = AVSpeechSynthesizer()
    private var paragraphs: [String] = []
    /// Characters before the start of each paragraph, plus the total at the
    /// end — so `charsBefore[i]` is how much has been spoken by the time
    /// paragraph `i` begins, and `charsBefore.last` is the whole article.
    /// Kept alongside `paragraphs` and rebuilt with it; the lock screen's
    /// clock is the only reader.
    private var charsBefore: [Int] = [0]
    private var index = 0
    private var rate: Float = AVSpeechUtteranceDefaultSpeechRate
    /// Voice chosen for THIS article, from its own language.
    private var voice: AVSpeechSynthesisVoice?
    private var title = ""
    /// The article's lead image, shown on the lock screen and in Control
    /// Centre instead of the grey placeholder Peter saw (#833).
    private var artwork: MPMediaItemArtwork?

    /// Called on every position change so the frontend can persist resume
    /// state and move its highlight. Set by the plugin.
    @objc public var onProgress: ((Int, Int) -> Void)?

    /// Called whenever playback starts, pauses or resumes — including from the
    /// LOCK SCREEN and Control Centre, which bypass the frontend entirely.
    ///
    /// Without this the transport shows the wrong icon after a lock-screen
    /// pause, and the next tap calls the wrong method.
    @objc public var onPlayingChanged: ((Bool) -> Void)?

    /// Called once when the article has been read to the end, or stopped.
    ///
    /// Distinct from `onProgress(count, count)`: position and liveness are
    /// different facts, and collapsing them left the transport stuck showing
    /// Pause forever after an article finished.
    ///
    /// The parameter is the REASON it is over, and it is load-bearing: a
    /// natural end starts the next listen from the top, while a stop the app
    /// performed to hand the audio session to a recording must keep the
    /// reader's place (#932).
    @objc public var onFinished: ((String) -> Void)?

    /// The word about to be spoken: paragraph index plus the UTF-16 range
    /// within that paragraph's text (the utterance string is the paragraph
    /// verbatim, so the range indexes straight into what the app split).
    /// Premium and Siri voices report every word; some compact voices report
    /// nothing, in which case the app highlights the paragraph only.
    @objc public var onRange: ((Int, Int, Int) -> Void)?

    override private init() {
        super.init()
        synth.delegate = self
    }

    // MARK: - Public surface

    /// Begin (or restart) playback of `text`, resuming at `startIndex`.
    ///
    /// `startIndex` is a paragraph index, clamped — a stored position from a
    /// since-edited article must not crash or silently start from the top.
    /// The language the current article was judged to be in ("en"), or nil.
    @objc public private(set) var language: String?

    /// `voiceByLanguage` is the user's own picks, keyed by language subtag
    /// ("en" -> a voice identifier). It wins over every heuristic below: there
    /// is NO API that tells an app which voice the user chose in Settings, so
    /// the app has to remember the choice itself — and honour it.
    /// `language` is detected by the caller OFF the main thread (up to 60
    /// recogniser passes on a long article — enough to hitch the UI right as
    /// Listen is tapped, per review) and handed in here.
    @objc public func start(
        text: String, title: String, startIndex: Int, rate: Float,
        voiceByLanguage: [String: String], language detected: String?,
        artwork image: UIImage?
    ) -> Bool {
        artwork = image.map { img in
            MPMediaItemArtwork(boundsSize: img.size) { _ in img }
        }
        // NOT `stop()`: that deactivates the audio session with
        // `.notifyOthersOnDeactivation`, so the very first Listen tap ducked
        // and un-ducked every other app's audio for no reason. Tearing down
        // the queue is all a restart needs.
        resetQueue()
        self.title = title
        self.rate = rate > 0 ? rate : AVSpeechUtteranceDefaultSpeechRate
        paragraphs = SpeechPlayer.splitIntoParagraphs(text)
        charsBefore = SpeechPlayer.cumulativeCharacters(paragraphs)
        guard !paragraphs.isEmpty else { return false }
        language = detected
        voice = SpeechPlayer.voice(forLanguage: language, chosen: voiceByLanguage)
        index = min(max(0, startIndex), paragraphs.count - 1)
        // The session is the gate, not the plugin's earlier state check: a
        // recording can begin during the language detection that runs between
        // the two. Refused means say nothing and leave no half-started
        // article behind.
        guard activateSession() else {
            resetQueue()
            return false
        }
        registerRemoteCommands()
        observeInterruptions()
        speakCurrent()
        return true
    }

    @objc public func pause() {
        // Guarded on the SESSION, not on the synthesiser's instantaneous
        // state. Nothing queued means the article already finished, and
        // re-publishing now-playing info then resurrected it on the lock
        // screen with a stale title — that is what this is for, and
        // `resetQueue` empties `paragraphs` exactly when it happens.
        //
        // It used to read `synth.isSpeaking || synth.isPaused`, which is a
        // different question and can be false for a live session — between
        // utterances, or after the app was relaunched with a paused article
        // restored and nothing queued. Answering it wrongly skipped the two
        // lines below, so the app showed Play while the lock screen still
        // showed Pause, and the next lock-screen tap spent itself correcting
        // the icon instead of playing (Peter, build 65).
        guard !paragraphs.isEmpty else { return }
        // `.immediate` rather than `.word`: on a lock-screen tap the user
        // expects silence now, and resume re-speaks the current paragraph from
        // its start anyway.
        if synth.isSpeaking { synth.pauseSpeaking(at: .immediate) }
        updateNowPlaying(playing: false, reason: "pause()")
        onPlayingChanged?(false)
    }

    @objc public func resume() {
        if synth.isPaused {
            synth.continueSpeaking()
        } else if !synth.isSpeaking && !paragraphs.isEmpty {
            // Paused across a process death: nothing is queued any more, so
            // re-speak from the remembered paragraph — unless a recording has
            // taken the session since.
            guard activateSession() else { return }
            speakCurrent()
        } else if paragraphs.isEmpty {
            // Finished or never started — nothing to resume.
            return
        }
        updateNowPlaying(playing: true, reason: "resume()")
        onPlayingChanged?(true)
    }

    /// The JS entry point (`ios_speech_stop`) and nothing else.
    ///
    /// `"ended"` is the destructive answer — it tells the frontend to start the
    /// next listen from the top — and it is right HERE only because the JS
    /// caller retires its own session before invoking this, so the `finished`
    /// handler bails before touching the position. Callers inside this module
    /// must use `stop(reason:)` and say what happened; a new one that reaches
    /// for this convenience gets the reader's place wiped with no diagnostic.
    @objc public func stop() { stop(reason: "ended") }

    /// `reason` rides the `finished` event to the frontend. Anything that
    /// stops speech on the user’s behalf rather than because the article ran
    /// out should name itself, or the reader loses their place.
    func stop(reason: String) {
        let wasLive = !paragraphs.isEmpty
        resetQueue()
        // Hand the lock screen back. Targets accumulate on the shared command
        // centre, so leaving these registered meant a Play tap during a
        // RECORDING reached this player too — refused by the arbiter, but it
        // is the recorder's transport now and only one owner should answer.
        removeRemoteCommands()
        // Through the arbiter: a late stop must not deactivate a session a
        // recording has since taken over.
        AudioSessionArbiter.shared.release(.speech)
        // Tell the frontend playback is over, so the transport can go away
        // instead of sitting there showing Pause for an article that ended.
        if wasLive { onFinished?(reason) }
    }

    /// Tear down the utterance queue and the lock-screen entry, WITHOUT
    /// touching the audio session — a restart needs this much and no more.
    private func resetQueue() {
        // `stopSpeaking` is a no-op on a PAUSED synthesiser: the paused
        // utterance stays queued, the next article queues behind it, and the
        // next Play continues the OLD one — the second article "read in the
        // first one's language" (Peter, 2026-09-04). Un-pause first; the
        // stop that follows in the same turn keeps it silent.
        if synth.isPaused { synth.continueSpeaking() }
        synth.stopSpeaking(at: .immediate)
        paragraphs = []
        charsBefore = [0]
        os_log("now-playing: stopped (resetQueue)", log: SpeechPlayer.logger, type: .info)
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        MPNowPlayingInfoCenter.default().playbackState = .stopped
    }

    /// Move `delta` paragraphs. Skipping past the end stops; before the start
    /// clamps to 0 (matching how podcast players behave at the boundaries).
    @objc public func skip(_ delta: Int) {
        guard !paragraphs.isEmpty else { return }
        let next = index + delta
        if next < 0 {
            index = 0
        } else if next >= paragraphs.count {
            stop(reason: "ended")
            return
        } else {
            index = next
        }
        synth.stopSpeaking(at: .immediate)
        speakCurrent()
    }

    @objc public func setRate(_ newRate: Float) {
        rate = newRate
        // Rate is fixed per utterance, so it only takes effect on the next
        // one. Re-speaking the current paragraph applies it immediately, which
        // is what a user dragging a speed slider expects to hear.
        if synth.isSpeaking {
            synth.stopSpeaking(at: .immediate)
            speakCurrent()
        }
    }

    /// Switch voice in place; the current paragraph is re-spoken so the user
    /// hears the change immediately, as with `setRate`.
    @objc public func setVoice(identifier: String) {
        guard let picked = AVSpeechSynthesisVoice(identifier: identifier) else { return }
        voice = picked
        // `isSpeaking` only, exactly as `setRate` — NOT `isPaused`. Re-speaking
        // while paused starts audio the user had stopped and flips the
        // transport to Playing under them (review finding). Paused, the new
        // voice simply takes effect from the next paragraph.
        if synth.isSpeaking && !synth.isPaused {
            synth.stopSpeaking(at: .immediate)
            speakCurrent()
        }
    }

    /// Installed voices for a language subtag, best first — the picker's list.
    @objc public static func voices(forLanguageCode code: String) -> [[String: Any]] {
        rankedVoices(forLanguageCode: code).map {
            [
                "id": $0.identifier,
                "name": $0.name,
                "language": $0.language,
                "quality": qualityName($0.quality),
            ]
        }
    }

    @objc public var currentIndex: Int { index }
    @objc public var paragraphCount: Int { paragraphs.count }
    @objc public var isPlaying: Bool { synth.isSpeaking && !synth.isPaused }

    // MARK: - Internals

    /// Paragraph split, with the empty runs dropped.
    ///
    /// Blank-line separated, because that is what the reader renders as a
    /// paragraph and what the extracted article gives us. A sentence split
    /// would make skip-back land mid-thought.
    static func splitIntoParagraphs(_ text: String) -> [String] {
        text.components(separatedBy: "\n\n")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    /// Running character totals for `paragraphs`, one entry longer than the
    /// input: the first is always 0, the last is the whole article.
    static func cumulativeCharacters(_ paragraphs: [String]) -> [Int] {
        var totals = [0]
        totals.reserveCapacity(paragraphs.count + 1)
        for paragraph in paragraphs { totals.append(totals[totals.count - 1] + paragraph.count) }
        return totals
    }

    private func speakCurrent() {
        guard index < paragraphs.count else { return }
        let utterance = AVSpeechUtterance(string: paragraphs[index])
        utterance.rate = rate
        utterance.voice = voice
        synth.speak(utterance)
        onProgress?(index, paragraphs.count)
        updateNowPlaying(playing: true, reason: "speakCurrent(paragraph)")
        onPlayingChanged?(true)
    }

    /// Pick a voice for the ARTICLE's language, not the device's.
    ///
    /// Left to iOS, an utterance with no voice is spoken in the system
    /// language: on a Swedish phone, an English article is read by a Swedish
    /// voice, which is close to unintelligible. Detection uses the text
    /// itself, so it is right for a library that mixes languages — which is
    /// the normal case for a read-later app.
    ///
    /// Falls back to the system default (nil) when detection is uncertain or
    /// no voice is installed for the detected language: a default voice is a
    /// worse reading, but silence would be a broken feature.
    static func voice(forLanguage code: String?, chosen: [String: String]) -> AVSpeechSynthesisVoice? {
        guard let code else { return nil }
        // 1. An explicit in-app pick, if it is still installed (voices can be
        //    deleted in Settings; a stale id must not silence us).
        if let id = chosen[code], let picked = AVSpeechSynthesisVoice(identifier: id) {
            log("chose %{public}@ via in-app pick", picked.identifier)
            return picked
        }
        // 2. The SYSTEM's default voice for the user's own region of this
        //    language — what Settings > Spoken Content configures. Peter's
        //    objection was exactly right: if he has selected an English voice
        //    there, the app must not make him select again. Taken only when it
        //    is enhanced/premium, because the factory default is compact and a
        //    compact answer here means iOS did NOT reflect a selection.
        if let system = systemDefaultVoice(forLanguageCode: code) {
            log("chose %{public}@ via system default", system.identifier)
            return system
        }
        // 3. Best installed voice: quality, then the user's region.
        let ranked = rankedVoices(forLanguageCode: code).first
        log("chose %{public}@ via ranking", ranked?.identifier ?? "nil")
        return ranked
    }

    /// iOS's own default voice for `code` — the one Settings › Spoken Content
    /// configures — when it is better than compact, i.e. when it reflects a
    /// choice the user made.
    ///
    /// Asked for EVERY installed region of the language, not only the user's
    /// own: Settings' "English" voice can be from any region (Peter picked
    /// Lee, en-AU), and querying just en-SE/en-US/en-GB never found it — the
    /// player fell through to the ranking and read with premium en-AU Karen,
    /// a different Australian voice. The user's regions are tried first so a
    /// tie between regions resolves the way their language list does.
    static func systemDefaultVoice(forLanguageCode code: String) -> AVSpeechSynthesisVoice? {
        let subtag: (String) -> String? = { $0.split(separator: "-").first.map(String.init) }
        let userRegions = Locale.preferredLanguages.filter { subtag($0) == code }
        let installedRegions = AVSpeechSynthesisVoice.speechVoices()
            .filter { subtag($0.language) == code && !isNoveltyVoice($0) }
            .map(\.language)
        var seen = Set<String>()
        let regions = (userRegions + (code == "en" ? ["en-US", "en-GB"] : []) + installedRegions)
            .filter { seen.insert($0.lowercased()).inserted }
        var best: AVSpeechSynthesisVoice?
        for tag in regions {
            guard let v = AVSpeechSynthesisVoice(language: tag) else { continue }
            log("system default for %{public}@ is %{public}@ (%{public}@)", tag, v.identifier, qualityName(v.quality))
            guard v.quality != .default, !isNoveltyVoice(v) else { continue }
            // Earlier regions win ties; a strictly better tier wins outright.
            if best == nil || quality(v.quality) > quality(best!.quality) { best = v }
        }
        return best
    }

    private static let logger = OSLog(subsystem: "com.notesage.app", category: "speech")
    private static func log(_ format: StaticString, _ args: CVarArg...) {
        // Visible in the device syslog — how the voice question gets answered
        // on hardware without a debugger attached.
        precondition(args.count <= 3, "log() forwards at most 3 arguments")
        switch args.count {
        case 0: os_log(format, log: logger, type: .info)
        case 1: os_log(format, log: logger, type: .info, args[0])
        case 2: os_log(format, log: logger, type: .info, args[0], args[1])
        default: os_log(format, log: logger, type: .info, args[0], args[1], args[2])
        }
    }

    /// Detect the article's language by a PER-PARAGRAPH majority vote.
    ///
    /// Feeding the whole document to `NLLanguageRecognizer` is what the obvious
    /// implementation does, and it is wrong often enough to matter. Measured
    /// against Peter's real library: an X capture whose title is localised
    /// ("Thariq (@trq212) **på** X") came back **Danish at 0.68** across 13,917
    /// characters of plain English prose, and another English article came back
    /// Norwegian at 0.74. One short foreign line at the top swung the verdict
    /// for the entire document.
    ///
    /// Neither more text nor `languageConstraints` helps — both made the WRONG
    /// answers more confident (da 0.68 -> 0.75), so no threshold or margin rule
    /// can separate them from the right ones. Voting can: on the same two
    /// documents the paragraphs split en=64/pl=1 and en=12/pl=1.
    ///
    /// It is also the right shape for the content — a foreign title, a pull
    /// quote, or a boilerplate footer is outvoted by the body instead of
    /// deciding for it.
    static func detectLanguage(_ text: String) -> String? {
        // Short paragraphs (headings, list items, handles) are exactly the
        // noise that misleads the recogniser, so only substantial prose votes.
        let substantial = text.components(separatedBy: "\n\n")
            .filter { $0.count >= MIN_VOTING_PARAGRAPH_CHARS }
        // Spread the sample over the WHOLE document rather than taking the
        // first N: a long foreign block quote or preface at the top would
        // otherwise be the entire electorate — the same unrepresentative-sample
        // bug this vote exists to fix, relocated (review finding).
        let stride = max(1, Int((Double(substantial.count) / Double(MAX_VOTING_PARAGRAPHS)).rounded(.up)))
        let paragraphs = Swift.stride(from: 0, to: substantial.count, by: stride).map { substantial[$0] }

        var votes: [String: Int] = [:]
        for paragraph in paragraphs {
            let recogniser = NLLanguageRecognizer()
            recogniser.processString(paragraph)
            guard let language = recogniser.dominantLanguage else { continue }
            let confidence = recogniser.languageHypotheses(withMaximum: 1)[language] ?? 0
            if confidence >= 0.5 { votes[language.rawValue, default: 0] += 1 }
        }

        if let winner = votes.max(by: { $0.value < $1.value }) {
            let total = votes.values.reduce(0, +)
            // A plurality is not enough for a genuinely mixed document; without
            // a majority, the system default is the safer answer.
            if Double(winner.value) / Double(total) > 0.5 { return winner.key }
            return nil
        }

        // Nothing long enough to vote — a short note, a list. Fall back to
        // whole-text detection, which is what voting replaces only because it
        // has more to work with.
        let recogniser = NLLanguageRecognizer()
        recogniser.processString(String(text.prefix(2000)))
        guard let language = recogniser.dominantLanguage else { return nil }
        let confidence = recogniser.languageHypotheses(withMaximum: 1)[language] ?? 0
        return confidence >= 0.5 ? language.rawValue : nil
    }

    /// Resolve a bare language subtag ("en") to an INSTALLED voice.
    ///
    /// `AVSpeechSynthesisVoice(language:)` does not reliably accept a bare
    /// subtag — it wants a region-qualified tag like "en-US" — and returns nil
    /// when it cannot resolve one, which silently falls back to the device
    /// language. Verified in the simulator: an English article was read by
    /// `com.apple.voice.super-compact.sv-SE.Alva` on a Swedish device.
    ///
    /// Matching against `speechVoices()` also guarantees the voice is actually
    /// present, rather than naming one iOS would have to download.
    /// Installed voices for a language, best first.
    ///
    /// Order: quality tier, then the user's OWN region for that language, then
    /// a fixed sensible order. The region step exists because ranking by
    /// quality alone picks arbitrarily among equals — on Peter's phone it
    /// chose premium en-AU Karen over the premium voice he had actually
    /// selected, which is what "it sounds like the regular Siri voice" was.
    static func rankedVoices(forLanguageCode code: String) -> [AVSpeechSynthesisVoice] {
        let candidates = AVSpeechSynthesisVoice.speechVoices().filter {
            // "en" matches "en-US" and "en-GB", but must not match "en" inside
            // some other tag — compare the subtag, not a substring.
            $0.language.split(separator: "-").first.map(String.init) == code
                && !isNoveltyVoice($0)
        }
        // The user's preferred regions for this language, in their order:
        // Locale.preferredLanguages is the list from Settings > Language.
        let userRegions = Locale.preferredLanguages
            .filter { $0.split(separator: "-").first.map(String.init) == code }
        func regionRank(_ v: AVSpeechSynthesisVoice) -> Int {
            if let i = userRegions.firstIndex(where: { $0.caseInsensitiveCompare(v.language) == .orderedSame }) {
                return i
            }
            // Past the user's own list, prefer the big two before the rest —
            // an English reader who never set a region still expects US or UK,
            // not Australian or Indian, by default.
            let fallback = ["en-US", "en-GB"]
            if let j = fallback.firstIndex(where: { $0.caseInsensitiveCompare(v.language) == .orderedSame }) {
                return userRegions.count + j
            }
            return userRegions.count + fallback.count
        }
        return candidates.sorted { a, b in
            if quality(a.quality) != quality(b.quality) { return quality(a.quality) > quality(b.quality) }
            if regionRank(a) != regionRank(b) { return regionRank(a) < regionRank(b) }
            return a.name < b.name
        }
    }

    /// Apple ships two families nobody wants reading an article: the classic
    /// novelty set (`com.apple.speech.synthesis.voice.*` — Albert, Bad News,
    /// Bahh, Bells, Boing, Bubbles, Zarvox…) and the Eloquence screen-reader
    /// family (`com.apple.eloquence.*` — Eddy, Flo, Grandma, Grandpa…). On the
    /// simulator they are 19 of the 25 English voices, and on a phone they
    /// bury the user's premium voices under a wall of jokes in the picker.
    /// Excluded from both the list and the automatic choice.
    static func isNoveltyVoice(_ v: AVSpeechSynthesisVoice) -> Bool {
        v.identifier.hasPrefix("com.apple.speech.synthesis.voice.")
            || v.identifier.hasPrefix("com.apple.eloquence.")
    }

    private static func qualityName(_ q: AVSpeechSynthesisVoiceQuality) -> String {
        switch q {
        case .premium: return "premium"
        case .enhanced: return "enhanced"
        default: return "default"
        }
    }

    private static func quality(_ q: AVSpeechSynthesisVoiceQuality) -> Int {
        switch q {
        case .premium: return 3
        case .enhanced: return 2
        default: return 1
        }
    }

    /// Claim the session for speech; `false` means a recording holds it and
    /// the caller must NOT speak.
    ///
    /// This was `try?` with the result dropped, so the one refusal the arbiter
    /// can raise was swallowed and playback continued regardless — the
    /// "recording beats listening" rule had no working enforcement path at
    /// all, since the plugin's own pre-check happens before an async language
    /// detection during which a recording can start.
    private func activateSession() -> Bool {
        // A recording being played back gives way first: one owner, and the
        // last thing the user started is the one that plays. Here rather than
        // in the plugin's `speechStart`, because this is the one place every
        // route into speaking passes through — and it is on the main thread,
        // which stopping a player has to be.
        //
        // "On the main thread" is true of every caller but possibly one: a
        // lock-screen Play reaches `resume()` straight from the remote
        // command centre, whose handler thread is not documented. The
        // hand-over asserts its thread, so rather than turn that doubt into
        // a crash, hop when needed. Stopping the player a moment after
        // speech has claimed the session is still correct — its release is
        // by role and releases nothing that is not its own.
        if Thread.isMainThread {
            AudioSessionArbiter.shared.yieldPlayback()
        } else {
            DispatchQueue.main.async { AudioSessionArbiter.shared.yieldPlayback() }
        }
        // `.spokenAudio` tells iOS this is speech, so it ducks correctly
        // against navigation prompts instead of fighting them.
        do {
            try AudioSessionArbiter.shared.claim(
                .speech, category: .playback, mode: .spokenAudio, options: [])
            return true
        } catch {
            os_log(
                "speech refused the session: %{public}@", log: SpeechPlayer.logger, type: .info,
                String(describing: error))
            return false
        }
    }

    /// Publish what the lock screen shows, and SAY WHO ASKED.
    ///
    /// The plate disagreeing with the app is a bug we have fixed once already
    /// (#889) and which came back without any of that fix being undone. It
    /// only shows itself on a locked device, where the web layer is throttled
    /// and cannot report, and the Simulator's lock screen draws no transport
    /// buttons at all — so the next occurrence has to explain itself. Every
    /// publish names its caller here; `log stream --predicate 'category ==
    /// "speech"'` then reads back the exact sequence.
    private func updateNowPlaying(playing: Bool, reason: String = "unspecified") {
        let spokenChars = charsBefore[min(index, charsBefore.count - 1)]
        let elapsed = librarySpeechSeconds(characters: spokenChars, rate: Double(rate))
        let duration = librarySpeechSeconds(characters: charsBefore.last ?? 0, rate: Double(rate))
        // The clock goes in the line too. "-1:11 on a 14-minute article" was
        // the whole of the last report, and a reason without the numbers it
        // published cannot answer that.
        os_log(
            "now-playing: %{public}@ (%{public}@) %{public}.0fs/%{public}.0fs para %d/%d",
            log: SpeechPlayer.logger, type: .info,
            playing ? "playing" : "paused", reason, elapsed, duration,
            index, max(paragraphs.count, 0))
        // The rate alone does not drive the lock screen's play/pause toggle:
        // with the audio session still active (it is, while paused — that is
        // what keeps the plate on screen), iOS kept showing Pause for a
        // paused article until the state was published explicitly.
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: title,
            MPNowPlayingInfoPropertyPlaybackRate: playing ? 1.0 : 0.0,
        ]
        // Seconds, estimated from the text. These two fields have a defined
        // meaning and iOS renders them as a clock, so putting the paragraph
        // INDEX and COUNT here — which is what this did — announced a
        // 14-minute article as "-1:11": 71 paragraphs drawn as 71 seconds
        // (Peter, device, 2026-09-15). A rough number in the right unit beats
        // an exact one in the wrong unit.
        //
        // Only the paragraph boundary is published. Between boundaries iOS
        // runs the clock itself from the playback rate above, so the estimate
        // is re-synchronised every paragraph instead of drifting all article.
        info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = elapsed
        info[MPMediaItemPropertyPlaybackDuration] = duration
        if let artwork { info[MPMediaItemPropertyArtwork] = artwork }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        // AFTER the info, which is the documented order: assigning
        // `nowPlayingInfo` republishes the whole entry, so a state set before
        // it is describing a version the system has not seen yet.
        MPNowPlayingInfoCenter.default().playbackState = playing ? .playing : .paused
    }

    private var remoteCommandsRegistered = false
    private var interruptionsObserved = false
    /// Was speech actually audible when an interruption began? Only then may
    /// its end resume — see the interruption observer.
    private var interruptedWhilePlaying = false

    /// A call, Siri, or another app taking the output stops the speech
    /// without a word to this player: the article fell silent while the app,
    /// the row's ring and the lock screen all still said Playing. Follow the
    /// session: an interruption is a pause, and iOS's "should resume" at its
    /// end is a resume.
    private func observeInterruptions() {
        guard !interruptionsObserved else { return }
        interruptionsObserved = true
        NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(), queue: .main
        ) { [weak self] note in
            guard let self,
                let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                let type = AVAudioSession.InterruptionType(rawValue: raw)
            else { return }
            switch type {
            case .began:
                // Remember whether this interrupted actual SPEECH. A user who
                // pressed Pause is already paused here, and resuming them when
                // the interruption ends starts an article they deliberately
                // stopped — and tells the lock screen it is playing while the
                // app, whose web layer is throttled in the background, still
                // shows Play.
                self.interruptedWhilePlaying = self.synth.isSpeaking && !self.synth.isPaused
                os_log(
                    "interruption began, wasPlaying=%{public}@", log: SpeechPlayer.logger,
                    type: .info, self.interruptedWhilePlaying ? "yes" : "no")
                self.pause()
            case .ended:
                let raw = note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
                let resumable = AVAudioSession.InterruptionOptions(rawValue: raw)
                    .contains(.shouldResume)
                os_log(
                    "interruption ended, shouldResume=%{public}@ wasPlaying=%{public}@",
                    log: SpeechPlayer.logger, type: .info, resumable ? "yes" : "no",
                    self.interruptedWhilePlaying ? "yes" : "no")
                if resumable, self.interruptedWhilePlaying { self.resume() }
                self.interruptedWhilePlaying = false
            @unknown default:
                break
            }
        }
    }

    private func registerRemoteCommands() {
        guard !remoteCommandsRegistered else { return }
        remoteCommandsRegistered = true
        let centre = MPRemoteCommandCenter.shared()
        centre.playCommand.addTarget { [weak self] _ in self?.resume(); return .success }
        centre.pauseCommand.addTarget { [weak self] _ in self?.pause(); return .success }
        centre.nextTrackCommand.addTarget { [weak self] _ in self?.skip(1); return .success }
        centre.previousTrackCommand.addTarget { [weak self] _ in self?.skip(-1); return .success }
    }

    private func removeRemoteCommands() {
        guard remoteCommandsRegistered else { return }
        remoteCommandsRegistered = false
        let centre = MPRemoteCommandCenter.shared()
        centre.playCommand.removeTarget(nil)
        centre.pauseCommand.removeTarget(nil)
        centre.nextTrackCommand.removeTarget(nil)
        centre.previousTrackCommand.removeTarget(nil)
    }
}

extension SpeechPlayer: AVSpeechSynthesizerDelegate {
    // The synthesiser's own word on pausing and continuing — these fire for
    // pauses this player did not make too, so the lock screen and the app
    // follow what is actually audible. Idempotent with pause()/resume().
    public func speechSynthesizer(
        _ synthesizer: AVSpeechSynthesizer, didPause utterance: AVSpeechUtterance
    ) {
        guard isCurrent(utterance) else { return }
        updateNowPlaying(playing: false, reason: "synth didPause")
        onPlayingChanged?(false)
    }

    public func speechSynthesizer(
        _ synthesizer: AVSpeechSynthesizer, didContinue utterance: AVSpeechUtterance
    ) {
        guard isCurrent(utterance) else { return }
        updateNowPlaying(playing: true, reason: "synth didContinue")
        onPlayingChanged?(true)
    }

    /// Only the paragraph the queue believes is current may drive state: the
    /// un-pause-then-stop in `resetQueue` reports a continue for the OLD
    /// article's utterance, which must not flip the new one to Playing.
    private func isCurrent(_ utterance: AVSpeechUtterance) -> Bool {
        index < paragraphs.count && utterance.speechString == paragraphs[index]
    }

    public func speechSynthesizer(
        _ synthesizer: AVSpeechSynthesizer,
        willSpeakRangeOfSpeechString characterRange: NSRange,
        utterance: AVSpeechUtterance
    ) {
        // Only for the paragraph the queue believes is current: a range from
        // an utterance cancelled by skip() or setRate() must not paint a word
        // in a paragraph that is no longer being read.
        guard index < paragraphs.count, utterance.speechString == paragraphs[index] else { return }
        onRange?(index, characterRange.location, characterRange.length)
    }

    public func speechSynthesizer(
        _ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance
    ) {
        // Advance only when the utterance ENDED naturally. skip() and
        // setRate() call stopSpeaking, which fires didCancel rather than
        // didFinish — so auto-advance cannot double-step past a paragraph.
        guard index + 1 < paragraphs.count else {
            stop(reason: "ended")
            return
        }
        index += 1
        speakCurrent()
    }
}
