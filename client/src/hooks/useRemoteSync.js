import { useEffect, useRef, useState } from "react";
import useLocalStorage from "./useLocalStorage";
import { slimVideo } from "../lib/library";
import { PROGRESS_KEY } from "../lib/progress";
import { VOLUME_KEY, MUTED_KEY, DEFAULT_VOLUME, isVolume } from "../lib/volume";
import { isActivePlayer } from "../lib/playerTab";

const POLL_MS = 3000;
// While the room's queue changed recently (someone is using a remote), devices
// look much more often, so the player answers a tap on the phone within a second.
const FAST_POLL_MS = 750;
const FAST_WINDOW_MS = 2 * 60 * 1000;
// A hidden tab with nothing playing has no need to follow remote changes
// quickly, unless it is the player (the remote is waiting on it).
const IDLE_POLL_MS = 15000;
// Buttons (play, pause, skip, repeat, mute) are saved at once; a volume change
// waits this long so dragging the slider does not send a save per step.
const VOLUME_PUSH_DELAY_MS = 400;

const slimQueueItem = (video) => {
  const slim = slimVideo(video);
  return slim && { ...slim, queueId: video.queueId };
};

function serialize({ queue, isPaused, isRepeat, volume, isMuted }) {
  return JSON.stringify({
    queue: queue.map(slimQueueItem).filter(Boolean),
    isPaused,
    isRepeat,
    volume: isVolume(volume) ? volume : DEFAULT_VOLUME,
    isMuted: isMuted === true,
  });
}

async function callQueueApi(body, signal) {
  const response = await fetch("/api/queue", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const isJson = response.headers.get("content-type")?.includes("application/json");
  // Local dev (plain vite) has no /api route and answers with HTML or 404.
  if (!isJson || response.status === 404) throw new Error("unavailable");
  if (!response.ok) throw new Error("error");
  return response.json();
}

/**
 * Sends where the player is in the video, for the other devices' "Now playing"
 * card. Best effort: a lost update is corrected by the next one.
 */
export function pushProgress({ id, queueId, position, duration, playing, playerId }) {
  return callQueueApi({ progress: { id, queueId, position, duration, playing, playerId } }).catch(() => {});
}

/**
 * Keeps the queue, pause, repeat and volume state identical on every device that
 * uses the same sync code. The state lives in MongoDB (/api/queue): each device
 * saves its changes and polls for the other devices' changes every few
 * seconds. Mount it once, high in the tree, so it runs on every page.
 *
 * Rules: the whole state is saved on every change and the latest save wins.
 * A device that connects adopts the saved state if there is one; otherwise it
 * seeds the server with its own.
 *
 * Returns "off" | "connecting" | "connected" | "reconnecting" | "unavailable" | "error".
 */
export default function useRemoteSync() {
  const [syncCode] = useLocalStorage("syncCode", "");
  const [queue, setQueue] = useLocalStorage("videoQueue", []);
  const [isPaused, setIsPaused] = useLocalStorage("isPaused", false);
  const [isRepeat, setIsRepeat] = useLocalStorage("isRepeat", false);
  const [volume, setVolume] = useLocalStorage(VOLUME_KEY, DEFAULT_VOLUME);
  const [isMuted, setIsMuted] = useLocalStorage(MUTED_KEY, false);
  const [, setProgress] = useLocalStorage(PROGRESS_KEY, null);
  const [status, setStatus] = useState("off");

  const stateRef = useRef({ queue, isPaused, isRepeat, volume, isMuted });
  stateRef.current = { queue, isPaused, isRepeat, volume, isMuted };
  // What the server is known to hold (as a string) and its revision.
  const syncedJsonRef = useRef(null);
  const revRef = useRef(-1);
  // The save on its way to the server (a promise), or null. Saves go one at a
  // time, in order, so an older save can never land after a newer one.
  const inFlightRef = useRef(null);
  // Counts finished saves, so a poll answered while a save landed is recognised
  // as possibly older than that save.
  const savesRef = useRef(0);
  const pushNowRef = useRef(null);
  // The volume the server is known to hold (see VOLUME_PUSH_DELAY_MS).
  const syncedVolumeRef = useRef(null);
  // When the room's queue state last changed, on this device's clock (ms).
  const lastChangeRef = useRef(0);

  // Connect, then poll for changes made on other devices.
  useEffect(() => {
    if (!syncCode) {
      setStatus("off");
      return;
    }

    const controller = new AbortController();
    let timer;
    let cancelled = false;
    // A poll is running (its own answer schedules the next one).
    let busy = false;
    // Polling gave up for good (no /api to poll).
    let stopped = false;
    setStatus("connecting");
    revRef.current = -1;
    syncedJsonRef.current = null;
    inFlightRef.current = null;

    const adopt = (state, rev) => {
      revRef.current = rev;
      syncedJsonRef.current = serialize(state);
      syncedVolumeRef.current = isVolume(state.volume) ? state.volume : DEFAULT_VOLUME;
      setQueue(state.queue);
      setIsPaused(state.isPaused);
      // An older server does not know about repeat; keep this device's setting then.
      if (typeof state.isRepeat === "boolean") setIsRepeat(state.isRepeat);
      // The same for volume (an older server does not keep it).
      if (isVolume(state.volume)) setVolume(state.volume);
      if (typeof state.isMuted === "boolean") setIsMuted(state.isMuted);
    };

    // Saves the current state. A save already on its way is waited for first:
    // comparing against the server before it answers could wrongly skip a change
    // (pause then resume during a save looked like "nothing changed"), and two
    // saves at once could land in the wrong order.
    const push = async () => {
      while (inFlightRef.current) await inFlightRef.current.catch(() => {});
      if (cancelled) return;
      const json = serialize(stateRef.current);
      if (json === syncedJsonRef.current) return;
      const pushed = JSON.parse(json);
      // The player's own saves (mostly the next video starting) are not remote activity.
      const fromPlayer = isActivePlayer();
      const request = callQueueApi({ push: pushed, ...(fromPlayer && { fromPlayer }) }, controller.signal);
      inFlightRef.current = request;
      try {
        const { rev } = await request;
        revRef.current = rev;
        syncedJsonRef.current = json;
        syncedVolumeRef.current = pushed.volume;
        savesRef.current += 1;
        if (!fromPlayer) lastChangeRef.current = Date.now();
      } finally {
        if (inFlightRef.current === request) inFlightRef.current = null;
      }
    };
    pushNowRef.current = push;

    // This device has a change the server does not have yet (being saved, or
    // waiting to be). Never set before the first contact: a device that
    // connects adopts the saved state instead of overwriting it.
    const hasUnsaved = () =>
      inFlightRef.current !== null ||
      (syncedJsonRef.current !== null && serialize(stateRef.current) !== syncedJsonRef.current);

    // The player's latest position, placed on this device's clock. A newer
    // snapshot already here (this device may be the player) is kept.
    const adoptProgress = (remote) => {
      if (!remote?.id) return;
      const at = Date.now() - (remote.age ?? 0);
      setProgress((local) =>
        local?.id === remote.id || (local && local.at >= at)
          ? local
          : {
              id: remote.id,
              queueId: remote.queueId,
              position: remote.position,
              duration: remote.duration,
              playing: remote.playing,
              playerId: remote.playerId,
              at,
            }
      );
    };

    // One look at the server. Returns true when polling should stop for good.
    const pollOnce = async () => {
      // A save on its way: poll after it, so its answer is not mixed up with ours.
      if (!inFlightRef.current) {
        try {
          if (hasUnsaved()) {
            // A local change is not saved yet (or its save failed): save it
            // rather than let the server's older state overwrite it.
            await push();
          } else {
            const savesBefore = savesRef.current;
            const result = await callQueueApi({ rev: revRef.current }, controller.signal);
            if (cancelled) return;
            adoptProgress(result.progress);
            if (Number.isFinite(result.idleMs)) {
              lastChangeRef.current = Math.max(lastChangeRef.current, Date.now() - result.idleMs);
            }
            if (!result.exists) {
              // Nothing saved yet for this code: seed it with this device's state.
              await push();
            } else if (savesRef.current !== savesBefore || hasUnsaved()) {
              // This device saved or changed something while the poll was out:
              // the answer may be older than that. The next poll looks again.
            } else if (result.changed) {
              adopt(result.state, result.rev);
            } else {
              revRef.current = result.rev;
            }
          }
          if (cancelled) return;
          setStatus("connected");
        } catch (err) {
          if (cancelled || err.name === "AbortError") return;
          // "error" = the server answered with a failure (e.g. database not set up);
          // anything else is a network problem and is retried.
          setStatus(
            err.message === "unavailable"
              ? "unavailable"
              : err.message === "error"
                ? "error"
                : "reconnecting"
          );
          if (err.message === "unavailable") return true; // nothing to retry against
        }
      }
      return false;
    };

    const nextDelay = () => {
      if (document.hidden && !isActivePlayer()) {
        return stateRef.current.isPaused ? IDLE_POLL_MS : POLL_MS;
      }
      return Date.now() - lastChangeRef.current < FAST_WINDOW_MS ? FAST_POLL_MS : POLL_MS;
    };

    const poll = async () => {
      busy = true;
      clearTimeout(timer);
      const stop = await pollOnce();
      busy = false;
      if (cancelled) return;
      if (stop) {
        stopped = true;
        return;
      }
      timer = setTimeout(poll, nextDelay());
    };
    poll();

    // Back on screen, refocused or back online: look now instead of waiting
    // for the next timer (a backgrounded tab's timers may have been held back).
    const wake = () => {
      if (cancelled || stopped || busy || document.visibilityState !== "visible") return;
      poll();
    };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    window.addEventListener("online", wake);

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
      window.removeEventListener("online", wake);
      clearTimeout(timer);
      controller.abort();
      pushNowRef.current = null;
    };
  }, [syncCode, setQueue, setIsPaused, setIsRepeat, setVolume, setIsMuted, setProgress]);

  // Save local changes as they happen (a volume change shortly after).
  useEffect(() => {
    if (status !== "connected") return;
    if (serialize({ queue, isPaused, isRepeat, volume, isMuted }) === syncedJsonRef.current) return;

    const volumeChanged = (isVolume(volume) ? volume : DEFAULT_VOLUME) !== syncedVolumeRef.current;
    const timer = setTimeout(() => {
      // A failed save is retried by the next poll (and it reports the problem).
      pushNowRef.current?.().catch(() => {});
    }, volumeChanged ? VOLUME_PUSH_DELAY_MS : 0);
    return () => clearTimeout(timer);
  }, [queue, isPaused, isRepeat, volume, isMuted, status]);

  return status;
}
