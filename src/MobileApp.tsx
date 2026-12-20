import { useEffect } from "react";
import { log } from "@/lib/logger";
import { t } from "@/lib/i18n";
import { iosContentReady } from "@/lib/ios-api";
import { ThemeProvider } from "@/components/ThemeProvider";
import { Toaster } from "@/components/ui/sonner";
import { useMobileStore } from "@/stores/mobile-store";
import { startInboxProgressSync } from "@/lib/inbox-progress-sync";
import { startSpeechEvents } from "@/lib/speech-controller";
import { Onboarding } from "@/components/mobile/Onboarding";
import { LibraryBrowser } from "@/components/mobile/LibraryBrowser";
import { useNotificationRoute } from "@/components/mobile/useNotificationRoute";
import { RecoverRecordingSheet } from "@/components/mobile/RecoverRecordingSheet";
import { startRecordingEvents, syncRecordingState } from "@/lib/recording-controller";
import { startAudioEvents, syncAudioState } from "@/lib/audio-controller";
import { Reader } from "@/components/mobile/Reader";
import { useNativeNavShell } from "@/components/mobile/useNativeNavShell";
import {
  useNativeLibrary,
  useNativeLibrarySpeech,
  useNativeLibraryView,
} from "@/components/mobile/useNativeLibrary";
import { HomeFolders } from "@/components/mobile/HomeFolders";
import { KnowledgeTopics } from "@/components/mobile/KnowledgeTopics";
import { KnowledgeTopicPage } from "@/components/mobile/KnowledgeTopicPage";
import { useInlineSweep } from "@/components/mobile/useInlineSweep";
import { SweepIndicator } from "@/components/mobile/SweepIndicator";

/**
 * Root of the iOS mobile shell — a read-only reader over the iCloud-synced
 * Notesage library (PRD `docs/prds/2026-06-28-ios-mobile-app.md`). Mounted in
 * place of the desktop `App`/`QuietLayout` by `main.tsx` when `isIos()`, so the
 * desktop lifecycle hooks (AI, ACP, watcher, git, editor) never run here.
 *
 * The only write path in the whole shell is the iOS Share Extension's capture
 * (a separate process) — this UI never mutates the library.
 */
export function MobileApp() {
  const grantState = useMobileStore((s) => s.grantState);
  const openDoc = useMobileStore((s) => s.openDoc);
  // The native navigation shell (PRD 2026-09-06-ios-native-navigation).
  // Mounted HERE, at the root, because it follows the STORE rather than any
  // one screen — a hook living inside `LibraryBrowser` would unmount the
  // moment a document opened, which is exactly when the stack has work to do.
  useNativeNavShell(grantState === "granted");
  // Folder browsing moves to a native screen (#1000). `LibraryBrowser` keeps
  // running — it still declares the chrome, which is already native — but
  // draws no rows when this answers true.
  const nativeLibrary = useNativeLibrary(grantState === "granted");
  // Mounted at the root beside it, never inside a collapsible surface — a
  // listener that only exists while some panel is open is the PR #474
  // regression class.
  useNativeLibrarySpeech(nativeLibrary);
  // The "…" menu is still declared by the web layer; this is what makes the
  // native screen obey it.
  useNativeLibraryView(nativeLibrary);

  const homeEditorOpen = useMobileStore((s) => s.homeEditorOpen);
  const knowledgeOpen = useMobileStore((s) => s.knowledgeOpen);
  const knowledgeTopic = useMobileStore((s) => s.knowledgeTopic);
  const refreshGrant = useMobileStore((s) => s.refreshGrant);

  // Mounted HERE, at the root, deliberately: it must keep working while the
  // user reads. Hosting it in LibraryBrowser would stop the sweep the moment a
  // document opened, because that component unmounts — the same class of bug
  // as scoping a global listener to a collapsible surface.
  const { progress: sweepProgress } = useInlineSweep();

  // Resolve the native grant once on mount — never trust a persisted flag.
  // The phone's read-later state is a write-through cache of the Inbox's
  // shared sidecar (`Inbox/.notesage/reading-progress.json`) — see
  // inbox-progress-sync.ts. Subscribed at the root: reading is exactly when
  // progress changes, and the listing has unmounted by then.
  useEffect(() => startInboxProgressSync(), []);
  // Read-aloud events feed the app-wide session (#833). At the root for the
  // same reason: playback outlives both the list and the article.
  useEffect(() => startSpeechEvents(), []);
  // The recorder, likewise app-wide: a meeting keeps recording while the
  // user browses or reads. On launch, ask where things stand — a force-quit
  // may have left a recording to recover.
  useEffect(() => startRecordingEvents(), []);
  useEffect(() => {
    if (grantState === "granted") void syncRecordingState();
  }, [grantState]);
  // Playing a recording back: the third thing that outlives every screen.
  // Its events feed the session here, and the native player is asked where
  // it stands on each return to the foreground — the web layer sleeps while
  // the screen is locked, which is exactly when a recording plays to its end.
  useEffect(() => startAudioEvents(), []);
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void syncAudioState();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);

  useNotificationRoute(grantState);
  // The badge is recounted on every return to the foreground: reading is
  // where the number changes, and the listing has unmounted by then.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void useMobileStore.getState().refreshUnread();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);

  useEffect(() => {
    void refreshGrant();
  }, [refreshGrant]);

  // Drop the native launch cover once we have actually painted (#675). Two
  // nested rAFs: the first fires before the browser paints this commit, the
  // second after — so the cover lifts onto real pixels, not an empty frame.
  // Errors are ignored: off-iOS there is no cover, and the native side also
  // removes it on a timeout.
  useEffect(() => {
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        void iosContentReady().catch(() => {});
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
  }, []);

  // Local-only JS diagnostics (#587): Apple's crash reporting sees only
  // NATIVE crashes — JS errors and unhandled rejections are invisible to it.
  // Forward them to the app's own on-device log via the existing logger
  // (log_frontend), which is never transmitted anywhere: the iOS binary
  // links no telemetry SDKs. Capped so an error loop can't flood the log.
  useEffect(() => {
    let logged = 0;
    const CAP = 50;
    const onError = (e: ErrorEvent) => {
      if (logged++ >= CAP) return;
      log.error("mobile-js", `Unhandled error: ${e.message} @ ${e.filename}:${e.lineno}`);
    };
    const onRejection = (e: PromiseRejectionEvent) => {
      if (logged++ >= CAP) return;
      log.error("mobile-js", `Unhandled rejection: ${String(e.reason)}`);
    };
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, []);

  // Keep the chrome islands anchored ("sticky"): when the on-screen keyboard
  // appears, iOS pans the visual viewport to reveal the focused input, which
  // shoves fixed/absolute chrome offscreen. `interactive-widget=
  // resizes-content` in the viewport meta prevents most of it; this guard
  // undoes any residual pan the moment it happens.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const settle = () => {
      if (window.scrollX !== 0 || window.scrollY !== 0) window.scrollTo(0, 0);
    };
    vv.addEventListener("scroll", settle);
    vv.addEventListener("resize", settle);
    return () => {
      vv.removeEventListener("scroll", settle);
      vv.removeEventListener("resize", settle);
    };
  }, []);

  return (
    <ThemeProvider>
      {/* `fixed inset-0` rather than `h-screen w-screen`: 100vh/100vw disagree
          with iOS's visual viewport, and a WKWebView sized that way lays out
          but does not composite until a touch invalidates the layer — the app
          looks blank until you tap it. Pinning to the viewport avoids vh units
          altogether. (gaimer, which works, uses no vh units at all.) */}
      <div className="mobile-shell fixed inset-0 overflow-hidden bg-background text-foreground">
        {grantState === "unknown" ? (
          <Splash />
        ) : grantState === "provisioning" ? (
          <Splash label={t("onboarding.provisioning")} />
        ) : grantState === "granted" ? (
          // Keyed by path: a document switch REMOUNTS the reader, so per-doc
          // state (find query, marks, refs) can never leak between documents.
          homeEditorOpen ? (
            <HomeFolders />
          ) : openDoc ? (
            <Reader key={openDoc.relPath} />
          ) : knowledgeOpen ? (
            // Below the reader on purpose: a document opened from a topic is
            // shown above it, and Back returns here.
            knowledgeTopic !== null ? (
              <KnowledgeTopicPage key={knowledgeTopic} name={knowledgeTopic} />
            ) : (
              <KnowledgeTopics />
            )
          ) : (
            // Home draws itself now too (#1000 step 4), so EVERY browsing
            // screen is native and this renders no rows at all. It stays
            // mounted for what it still owns: the listing the native menus
            // are built from, the sweep, the chrome. The old
            // `folderDepth > 0` gate dates from when Home was web, and left
            // this rendering an invisible second Home underneath the real
            // one.
            <LibraryBrowser nativeContent={nativeLibrary} />
          )
        ) : (
          <Onboarding />
        )}
      </div>
      {/* Passive, non-blocking: appears only while a sweep runs.
          Outside the shell div so it is never clipped by its overflow. */}
      <SweepIndicator progress={sweepProgress} />
      {grantState === "granted" && <RecoverRecordingSheet />}
      {/* Clear of the native chrome. The back button, breadcrumb and "…" are
          UIKit hosts sitting ABOVE the web view, so a toast at the top of the
          page renders underneath them — a recording error was invisible on
          device (Peter, build 50). The islands occupy roughly 56pt below the
          safe area; 76 leaves a margin without pushing toasts into the list. */}
      <Toaster
        position="top-center"
        offset={{ top: "calc(env(safe-area-inset-top) + 76px)" }}
      />
    </ThemeProvider>
  );
}

/**
 * Neutral splash shown while the grant resolves (no flash of onboarding).
 * With a `label` it is the `provisioning` state: the iCloud container is
 * being initialised on a first launch, which can take seconds — one line of
 * muted copy under the ring, no progress bar (there is no progress to
 * report), nothing to tap.
 */
function Splash({ label }: { label?: string }) {
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-4 px-8 text-center">
      {/* An SVG ring rather than a bordered div — see the matching comment in
          LibraryBrowser. A `border-t-*` tint on a 2px circle was reported as
          "just a circle" with no discernible motion; an explicit stroked arc
          has nothing to override and reads at any size. */}
      <svg viewBox="0 0 24 24" className="h-6 w-6 animate-spin" aria-label="Loading" role="img">
        <circle cx="12" cy="12" r="10" fill="none" stroke="var(--color-muted)" strokeWidth="2.5" />
        <circle
          cx="12"
          cy="12"
          r="10"
          fill="none"
          stroke="var(--color-foreground)"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeDasharray="15.7 47.1"
        />
      </svg>
      {label && (
        <p role="status" className="max-w-sm text-sm leading-relaxed text-muted-foreground">
          {label}
        </p>
      )}
    </div>
  );
}

export default MobileApp;
