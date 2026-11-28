import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import useLocalStorage from "./useLocalStorage";
import { mergeLibrary, slimVideo } from "../lib/library";
import { clearRoomData } from "../lib/roomData";
import {
  getLibraryGeneration,
  getLibraryState,
  updateLibrary,
  useLibraryState,
} from "../lib/libraryStore";

const SYNC_DELAY_MS = 2000;
// While the tab is visible, other devices' changes are picked up this often.
const POLL_MS = 60 * 1000;
// The server takes at most this many adds and removals per request; the rest
// follow in the next requests of the same sync.
const PER_REQUEST = 500;
const MAX_ROUNDS = 200;

// The Set of a syncedIds array, built once per array.
const knownCache = new WeakMap();
function knownSet(ids) {
  let set = knownCache.get(ids);
  if (!set) {
    set = new Set(ids);
    knownCache.set(ids, set);
  }
  return set;
}

/**
 * Applies the server's changes to a library: removals drop the video, videos
 * are added (or replaced in place). `hidden` are videos removed on this device
 * that the server has not heard about yet.
 */
function applyChanges(library, changes, hidden) {
  if (changes.length === 0) return library;
  const byId = new Map(library.map((v) => [v.id.videoId, v]));
  for (const change of changes) {
    if (change.removed) {
      byId.delete(change.id);
    } else {
      const video = slimVideo(change.video);
      if (video && !hidden.has(video.id.videoId)) byId.set(video.id.videoId, video);
    }
  }
  return [...byId.values()];
}

/**
 * The library is every video the user has ever added to the queue. It is kept
 * in this browser (IndexedDB, see libraryStore) and, in a room, synced with the
 * room's copy on the server (/api/library) so every device ends up with the
 * same list.
 *
 * Only changes travel: this device sends the videos the server does not have
 * yet (`syncedIds` = what the server is known to have) and its removals, and
 * gets back what changed since its last sync (`since`), a page at a time. A
 * device that never synced downloads the whole library in pages.
 *
 * Merging is a union, so videos are never lost. "Delete all" empties the server
 * copy first and bumps the room's epoch, which makes every other device drop
 * its copy and download the (now empty) library again.
 */
export default function useLibrary() {
  // The library and its sync state (libraryStore):
  //   epoch      the deletion epoch this device last saw (null = never synced with epochs)
  //   since      the last change this device has (null = never synced in this format)
  //   syncedIds  videos the server is known to have; the rest is still to send
  //   removals   videos removed on this device that the server has not heard about yet
  const { ready, videos: library, syncedIds, removals: pendingRemovals } = useLibraryState();
  const [syncCode, setSyncCodeRaw] = useLocalStorage("syncCode", "");
  // The room this device's data belongs to. It outlives "Turn off sync", so a
  // different code can be recognised as a different room.
  const [lastSyncCode, setLastSyncCode] = useLocalStorage("lastSyncCode", "");
  const lastSyncCodeRef = useRef(lastSyncCode);
  lastSyncCodeRef.current = lastSyncCode;
  const syncCodeRef = useRef(syncCode);
  syncCodeRef.current = syncCode;
  // Devices that were already syncing before this was added: remember their room.
  useEffect(() => {
    if (syncCode && !lastSyncCode) setLastSyncCode(syncCode);
  }, [syncCode, lastSyncCode, setLastSyncCode]);

  const known = useMemo(() => knownSet(syncedIds), [syncedIds]);
  const unsentCount = useMemo(
    () => library.reduce((n, v) => (known.has(v.id.videoId) ? n : n + 1), 0),
    [library, known]
  );

  // A device that enters the code of the room it already belongs to (or its first
  // code) adds its own videos to the shared library. Entering a different room's
  // code first empties this device's data, so one room's library, queue and
  // flags are never copied into another.
  const setSyncCode = useCallback(
    (code) => {
      if (code) {
        const previous = lastSyncCodeRef.current;
        if (previous && previous !== code) clearRoomData();
        setLastSyncCode(code);
      } else if (syncCodeRef.current) {
        setLastSyncCode(syncCodeRef.current);
      }
      updateLibrary(() => ({ epoch: code ? "join" : null, since: null, syncedIds: [], removals: [] }));
      setSyncCodeRaw(code);
    },
    [setSyncCodeRaw, setLastSyncCode]
  );
  // "off" | "syncing" | "synced" | "unavailable" | "error"
  const [status, setStatus] = useState("off");
  // True while the whole library is downloading, page by page (first sync, or
  // after Delete all on another device), for the library's loading spinner.
  const [downloading, setDownloading] = useState(false);

  // Videos saved before titles were decoded still show "&#39;" and the like:
  // clean them once on this device.
  useEffect(() => {
    const hasEntity = library.some((v) =>
      /&(#x[\da-f]+|#\d+|[a-z]+);/i.test(`${v.snippet?.title} ${v.snippet?.channelTitle}`)
    );
    if (!hasEntity) return;
    updateLibrary(({ videos }) => {
      const cleaned = mergeLibrary(videos, []);
      // An entity this decoder does not know stays as it is: do not loop on it.
      return JSON.stringify(cleaned) === JSON.stringify(videos) ? null : { videos: cleaned };
    });
  }, [library]);

  const addToLibrary = useCallback(
    (videos) => updateLibrary((s) => ({ videos: mergeLibrary(s.videos, videos) })),
    []
  );

  // Takes one video out of the library on this device and, in a room, on all.
  const removeFromLibrary = useCallback(
    (videoId) => {
      updateLibrary((s) => ({
        videos: s.videos.filter((v) => v.id.videoId !== videoId),
        removals: syncCode && !s.removals.includes(videoId) ? [...s.removals, videoId] : s.removals,
      }));
    },
    [syncCode]
  );

  // Removes several videos at once (Delete all with a search: the matches).
  const removeManyFromLibrary = useCallback(
    (videoIds) => {
      const gone = new Set(videoIds);
      if (gone.size === 0) return;
      updateLibrary((s) => {
        const pending = new Set(s.removals);
        return {
          videos: s.videos.filter((v) => !gone.has(v.id.videoId)),
          removals: syncCode ? [...s.removals, ...[...gone].filter((id) => !pending.has(id))] : s.removals,
        };
      });
    },
    [syncCode]
  );

  // One request: send up to PER_REQUEST adds and removals, apply one page of
  // changes. Returns true when there is more to send or to download.
  const syncOnce = useCallback(async (signal) => {
    const generation = getLibraryGeneration();
    const before = getLibraryState();
    const knownBefore = knownSet(before.syncedIds);
    const added = before.videos.filter((v) => !knownBefore.has(v.id.videoId)).slice(0, PER_REQUEST);
    const removed = before.removals.slice(0, PER_REQUEST);
    const response = await fetch("/api/library", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ v: 2, epoch: before.epoch, since: before.since ?? 0, added, removed }),
      signal,
    });
    const isJson = response.headers.get("content-type")?.includes("application/json");
    // Local dev (plain vite) has no /api route and answers with HTML or 404.
    if (!isJson || response.status === 404) throw new Error("unavailable");
    if (!response.ok) throw new Error("error");
    const data = await response.json();
    // The device left the room meanwhile: this answer is about the old one.
    if (generation !== getLibraryGeneration()) return false;
    // The server only moved the room's old library this time: send it all again.
    if (data.retry) return true;
    // A reset means the whole library comes again, page by page.
    if (data.reset && data.more) setDownloading(true);

    let nextKnown = new Set();
    let stillPending = [];
    updateLibrary((s) => {
      // Removals sent are now the server's business; ones made meanwhile stay pending.
      const sentGone = new Set(removed);
      stillPending = data.reset ? [] : s.removals.filter((id) => !sentGone.has(id));
      const hidden = new Set(stillPending);

      // What the server now has: what it had, what was just sent, and the page's changes.
      nextKnown = new Set(data.reset ? [] : knownSet(s.syncedIds));
      if (!data.reset) for (const v of added) nextKnown.add(v.id.videoId);
      for (const change of data.changes) {
        if (change.removed) nextKnown.delete(change.id);
        else if (change.video?.id?.videoId) nextKnown.add(change.video.id.videoId);
      }
      const nextSyncedIds = [...nextKnown];
      knownCache.set(nextSyncedIds, nextKnown);

      return {
        // A reset (the library was deleted elsewhere) drops this device's copy.
        videos: applyChanges(data.reset ? [] : s.videos, data.changes, hidden),
        syncedIds: nextSyncedIds,
        removals: stillPending.length === s.removals.length ? s.removals : stillPending,
        epoch: data.epoch,
        since: data.since,
      };
    });

    const unsent = getLibraryState().videos.some((v) => !nextKnown.has(v.id.videoId));
    return Boolean(data.more) || unsent || stillPending.length > 0;
  }, []);

  // Runs requests until everything is sent and downloaded. Only one sync runs at
  // a time; a sync asked for meanwhile runs right after.
  const runningRef = useRef(false);
  const againRef = useRef(false);
  const sync = useCallback(async () => {
    if (runningRef.current) {
      againRef.current = true;
      return;
    }
    runningRef.current = true;
    setStatus("syncing");
    // Never synced: the whole library is about to come.
    if (!getLibraryState().since) setDownloading(true);
    try {
      let rounds = 0;
      let more = true;
      while ((more || againRef.current) && rounds < MAX_ROUNDS && syncCodeRef.current) {
        againRef.current = false;
        more = await syncOnce();
        rounds += 1;
      }
      setStatus("synced");
    } catch (err) {
      setStatus(err.message === "unavailable" ? "unavailable" : "error");
    } finally {
      runningRef.current = false;
      // Done, or stopped early (error, room left): no spinner left hanging. The
      // next sync carries on from the last page received.
      setDownloading(false);
    }
  }, [syncOnce]);

  // Sync on entering a room (once the saved library is read), and every minute
  // while the tab is visible.
  useEffect(() => {
    if (!syncCode) {
      setStatus("off");
      return;
    }
    if (!ready) return;
    sync();
    const timer = setInterval(() => {
      if (!document.hidden) sync();
    }, POLL_MS);
    const onVisible = () => {
      if (!document.hidden) sync();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [syncCode, ready, sync]);

  // Send local changes shortly after they happen.
  useEffect(() => {
    if (!ready || !syncCode || (unsentCount === 0 && pendingRemovals.length === 0)) return;
    const timer = setTimeout(sync, SYNC_DELAY_MS);
    return () => clearTimeout(timer);
  }, [ready, syncCode, unsentCount, pendingRemovals.length, sync]);

  // Deletes the whole library. Resolves to true on success; in a room, a
  // failed server call leaves the library untouched and resolves to false.
  const clearLibrary = useCallback(async () => {
    if (syncCode) {
      try {
        const response = await fetch("/api/library", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ v: 2, clear: true }),
        });
        if (!response.ok) return false;
        const { epoch: newEpoch } = await response.json();
        updateLibrary((s) => ({
          videos: [],
          removals: [],
          syncedIds: [],
          epoch: Number.isInteger(newEpoch) ? newEpoch : s.epoch,
        }));
        return true;
      } catch {
        return false;
      }
    }
    updateLibrary(() => ({ videos: [] }));
    return true;
  }, [syncCode]);

  const retrySync = useCallback(() => sync(), [sync]);

  return {
    library,
    addToLibrary,
    syncCode,
    lastSyncCode,
    setSyncCode,
    status,
    // Also while the saved library is being read at start-up.
    downloading: downloading || !ready,
    retrySync,
    clearLibrary,
    removeFromLibrary,
    removeManyFromLibrary,
  };
}
