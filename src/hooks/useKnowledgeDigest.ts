import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { log } from "@/lib/logger";
import { useFlag } from "@/stores/flag-store";
import { useInboxStore } from "@/stores/inbox-store";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import {
  digestRouteKey,
  localDay,
  RETRY_AFTER_MS,
  useKnowledgeDigestStore,
  WIDE_SCOPE_POLL_MS,
} from "@/stores/knowledge-digest-store";
import { useConnectionsStore } from "@/stores/connections-store";
import { useRoutingStore } from "@/stores/routing-store";
import { useKnowledgeMeaningStore } from "@/stores/knowledge-meaning-store";
import type { MeaningDownloadProgress, MeaningProgress } from "@/lib/knowledge/types";

/**
 * useKnowledgeDigest — what makes Inbox captures turn into knowledge without
 * anyone asking.
 *
 * Mounted once in `App.tsx`, not in the Knowledge screen or the sidebar row:
 * both unmount (the sidebar on ⌘⇧L), and the whole point is that a capture
 * shared from the phone is read while the user is doing something else.
 *
 * Does nothing at all while the Labs flag is off — no command is called, no
 * document leaves the machine. Turning it off mid-session also closes the
 * Knowledge screen and clears what the Inbox rows were showing.
 *
 * 1. When the library root is known: pick up records another Mac wrote. The
 *    backend refuses everything until the app has told it where the library
 *    is, so this asks again until it answers; nothing else starts before.
 * 2. Whenever the Inbox listing changes (and once at launch): read what is
 *    waiting, after a pause so a burst of shares is one pass, and fetch the
 *    summaries the Inbox rows show.
 * 3. When a digest is saved: refresh whatever is on screen.
 * 4. After the connection stopped answering: try again later.
 * 5. While more than the Inbox is read (recordings, the whole library): look
 *    again every so often, since nothing announces a note that has settled.
 * 6. Search by meaning: hear how its preparation and its download are going,
 *    and at launch let it catch up with claims that arrived while the model
 *    was not there. Nothing happens here without the model, which only the
 *    user downloads.
 * 7. When what stood in the way of reading may be gone — a connection added
 *    or Agent Tasks routed elsewhere, the daily limit raised, a new day —
 *    look again, so "no connection" and "today's limit is reached" do not
 *    stay on screen after their cause has been dealt with.
 */

/** A share writes the file and its sidecar, and several shares arrive
 *  together; wait for the listing to settle before reading. */
export const DIGEST_SETTLE_MS = 4000;

/** While the backend does not know the library yet: how often to ask, and
 *  for how long (a minute) before giving up until the next launch or the
 *  Knowledge screen being opened. */
const READY_POLL_MS = 1500;
const READY_ATTEMPTS = 40;

/** Saves arrive one per document during a pass; repaint at most this often. */
const REFRESH_DEBOUNCE_MS = 400;

/** The daily limit is typed a digit at a time; wait for the number to stand. */
export const LIMIT_SETTLE_MS = 1000;

/** How often to ask whether the day has changed. Asked rather than timed to
 *  midnight: a timer does not run while the Mac sleeps through it. */
export const DAY_CHECK_MS = 60 * 1000;

function warn(what: string) {
  return (error: unknown) => log.warn("knowledge", what, error);
}

/** For a listener that could not be set up: say so, and leave nothing to undo. */
function warnAndNothing(what: string) {
  return (error: unknown): undefined => {
    log.warn("knowledge", what, error);
    return undefined;
  };
}

function loadBriefs(): Promise<void> {
  const paths = useInboxStore.getState().items.map((item) => item.path);
  return useKnowledgeStore.getState().loadBriefs(paths);
}

export function useKnowledgeDigest(): void {
  const enabled = useFlag("knowledge");
  const dir = useInboxStore((s) => s.dir);
  const items = useInboxStore((s) => s.items);
  const retryAt = useKnowledgeDigestStore((s) => s.retryAt);
  const wideScope = useKnowledgeDigestStore((s) => s.includeTranscripts || s.includeLibrary);
  const ready = useKnowledgeStore((s) => s.ready);

  // 0. Switched off in Settings while the app is running: take the screen and
  //    the summaries on the Inbox rows with it, not only the sidebar row. No
  //    command is called for this.
  useEffect(() => {
    if (enabled) return;
    const store = useKnowledgeStore.getState();
    store.closeKnowledge();
    if (Object.keys(store.briefs).length > 0) useKnowledgeStore.setState({ briefs: {} });
  }, [enabled]);

  // 1. Records are files in the library, which iCloud carries between Macs;
  //    the database is this Mac's own and is brought up to date from them.
  useEffect(() => {
    if (!enabled || !dir) return;
    let cancelled = false;
    let timer: number | null = null;
    let attempts = 0;
    const attempt = () => {
      useKnowledgeStore
        .getState()
        .sync()
        .then((synced) => {
          if (synced || cancelled) return;
          // Not ready: the launch sequence has not reported the library yet.
          attempts += 1;
          if (attempts < READY_ATTEMPTS) timer = window.setTimeout(attempt, READY_POLL_MS);
          else log.warn("knowledge", "The knowledge store never became ready");
        })
        .catch(warn("Could not sync knowledge records"));
    };
    attempt();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [enabled, dir]);

  // 2. The listing is the signal; the backend decides what is actually new.
  useEffect(() => {
    if (!enabled || !dir || !ready) return;
    loadBriefs().catch(warn("Could not load digest summaries"));
    const timer = window.setTimeout(() => {
      useKnowledgeDigestStore.getState().run().catch(warn("Inbox processing failed"));
    }, DIGEST_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [enabled, dir, items, ready]);

  // 3. One event per saved or forgotten digest.
  useEffect(() => {
    if (!enabled) return;
    let timer: number | null = null;
    const unlisten = listen("knowledge-changed", () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        useKnowledgeStore.getState().refresh().catch(warn("Could not refresh knowledge"));
        loadBriefs().catch(warn("Could not load digest summaries"));
      }, REFRESH_DEBOUNCE_MS);
    });
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      void unlisten.then((fn) => fn()).catch(() => {});
    };
  }, [enabled]);

  // 4. `run()` refuses before `retryAt`; nothing else would call it again on
  //    a quiet Inbox, and a provider outage should not need a relaunch.
  useEffect(() => {
    if (!enabled || retryAt === 0) return;
    const wait = Math.min(Math.max(retryAt - Date.now(), 0), RETRY_AFTER_MS) + 1000;
    const timer = window.setTimeout(() => {
      useKnowledgeDigestStore.getState().run().catch(warn("Inbox processing failed"));
    }, wait);
    return () => window.clearTimeout(timer);
  }, [enabled, retryAt]);

  // 5. The Inbox announces itself through its listing; a note outside it
  //    becomes readable just by being left alone for a while. Also looks once
  //    shortly after the wider scope is switched on.
  useEffect(() => {
    if (!enabled || !dir || !ready || !wideScope) return;
    const look = () => {
      useKnowledgeDigestStore.getState().run().catch(warn("Library processing failed"));
    };
    const first = window.setTimeout(look, DIGEST_SETTLE_MS);
    const timer = window.setInterval(look, WIDE_SCOPE_POLL_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [enabled, dir, ready, wideScope]);

  // 6. Search by meaning.
  useEffect(() => {
    if (!enabled || !ready) return;
    let cancelled = false;
    // Each is given its handler for a failure here, where it is made: one
    // that could not be set up must not reject with nobody listening.
    const progress = listen<MeaningProgress>("knowledge-meaning-progress", (event) => {
      if (!cancelled) useKnowledgeMeaningStore.getState().onProgress(event.payload);
    }).catch(warnAndNothing("Could not listen for search by meaning getting ready"));
    const download = listen<MeaningDownloadProgress>("knowledge-meaning-download-progress", (event) => {
      if (!cancelled) useKnowledgeMeaningStore.getState().onDownloadProgress(event.payload);
    }).catch(warnAndNothing("Could not listen for the search by meaning download"));
    // Started once both are listening, so no progress is told to nobody —
    // and not at all if Knowledge was switched off in the meantime.
    void Promise.all([progress, download]).then(() => {
      if (cancelled) return;
      useKnowledgeMeaningStore.getState().start().catch(warn("Could not start search by meaning"));
    });
    return () => {
      cancelled = true;
      for (const unlisten of [progress, download]) void unlisten.then((fn) => fn?.());
    };
  }, [enabled, ready]);

  // 7. The statuses `run()` leaves on its way out — no connection, one that
  //    cannot do this, today's limit — say what was true then. Nothing else
  //    calls it again when the cause is dealt with on a quiet Inbox.
  useEffect(() => {
    if (!enabled || !dir || !ready) return;
    const reconsider = (rerouted: boolean) => {
      useKnowledgeDigestStore.getState().reconsider({ rerouted }).catch(warn("Could not look at the reading again"));
    };

    // The route is made of two stores: which connection a use case points
    // at, and the connections themselves (one may have just been added).
    let route = digestRouteKey();
    const onRouting = () => {
      const now = digestRouteKey();
      if (now === route) return;
      route = now;
      reconsider(true);
    };
    const unsubscribeRouting = useRoutingStore.subscribe(onRouting);
    const unsubscribeConnections = useConnectionsStore.subscribe(onRouting);

    let limitTimer: number | null = null;
    const unsubscribeLimit = useKnowledgeDigestStore.subscribe((state, previous) => {
      if (state.dailyLimit <= previous.dailyLimit) return;
      if (limitTimer !== null) window.clearTimeout(limitTimer);
      limitTimer = window.setTimeout(() => {
        limitTimer = null;
        reconsider(false);
      }, LIMIT_SETTLE_MS);
    });

    let day = localDay();
    const dayTimer = window.setInterval(() => {
      const today = localDay();
      if (today === day) return;
      day = today;
      reconsider(false);
    }, DAY_CHECK_MS);

    return () => {
      unsubscribeRouting();
      unsubscribeConnections();
      unsubscribeLimit();
      if (limitTimer !== null) window.clearTimeout(limitTimer);
      window.clearInterval(dayTimer);
    };
  }, [enabled, dir, ready]);
}
