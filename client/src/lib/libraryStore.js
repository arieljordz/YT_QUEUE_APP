// The library and the state of its sync with the room, kept in IndexedDB.
//
// It used to live in localStorage, which blocks the page on every read and
// write, re-serialised the whole library (megabytes) on every change, and holds
// only about 5 MB, so a big library silently stopped being saved. Here:
// - one copy in memory, shared by every component (no parsing per component);
// - writes are batched and save only the videos that changed;
// - the videos and the sync position (`since`) are saved in ONE transaction, so
//   the saved position never runs ahead of the saved videos.
//
// State: { ready, videos, syncedIds, since, epoch, removals } (see useLibrary).
// `ready` is false until the saved copy is read; updates made before that are
// applied right after it. Other tabs are told through a BroadcastChannel and
// read the saved copy again. Without IndexedDB (some private windows) the
// library lives in memory only, starting from what localStorage still has.

import { useSyncExternalStore } from "react";

const DB_NAME = "yt-queue-library";
const VIDEOS = "videos"; // videoId -> { n, video }   (n = place in the library)
const META = "meta"; // "sync" -> { syncedIds, since, epoch, removals }
const META_KEY = "sync";
const FLUSH_MS = 300;

// Where the library was kept before; read once, then removed.
const LEGACY = {
  videos: "videoLibrary",
  syncedIds: "librarySyncedIds",
  since: "librarySince",
  epoch: "libraryEpoch",
  removals: "libraryRemovals",
};

const EMPTY = { videos: [], syncedIds: [], since: null, epoch: null, removals: [] };

let state = { ...EMPTY, ready: false };
const listeners = new Set();
let early = []; // updates made before the saved copy was read

// What IndexedDB holds, to save only the differences.
let saved = { byId: new Map(), meta: null, nextN: 1 };
let db = null; // null = memory only
let dirty = false;
let flushTimer = null;
let flushing = null;
let migrated = false; // the legacy keys can go once the first save is done
let generation = 0; // goes up on reset, so a sync answer for an older room is dropped

const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(DB_NAME) : null;

function emit() {
  for (const listener of listeners) listener();
}

function setState(next) {
  state = next;
  emit();
}

// ---------------------------------------------------------------- IndexedDB

function openDb() {
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(VIDEOS);
        request.result.createObjectStore(META);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/** Everything saved: { records: [{ id, n, video }], meta } or null on failure. */
function readAll(database) {
  return new Promise((resolve) => {
    try {
      const tx = database.transaction([VIDEOS, META], "readonly");
      const keysReq = tx.objectStore(VIDEOS).getAllKeys();
      const valuesReq = tx.objectStore(VIDEOS).getAll();
      const metaReq = tx.objectStore(META).get(META_KEY);
      tx.oncomplete = () => {
        const keys = keysReq.result;
        const records = valuesReq.result.map((value, i) => ({ id: keys[i], ...value }));
        resolve({ records, meta: metaReq.result ?? null });
      };
      tx.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/** Rebuilds the in-memory state and the saved snapshot from what IndexedDB holds. */
function fromSaved({ records, meta }) {
  records.sort((a, b) => a.n - b.n);
  const byId = new Map();
  let nextN = 1;
  for (const r of records) {
    byId.set(r.id, { n: r.n, video: r.video });
    nextN = Math.max(nextN, r.n + 1);
  }
  saved = { byId, meta, nextN };
  return {
    videos: records.map((r) => r.video),
    syncedIds: meta?.syncedIds ?? [],
    since: meta?.since ?? null,
    epoch: meta?.epoch ?? null,
    removals: meta?.removals ?? [],
  };
}

function readLegacy() {
  const read = (key, fallback) => {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  };
  const list = (key) => {
    const value = read(key, []);
    return Array.isArray(value) ? value : [];
  };
  return {
    videos: list(LEGACY.videos).filter((v) => typeof v?.id?.videoId === "string"),
    syncedIds: list(LEGACY.syncedIds),
    since: read(LEGACY.since, null),
    epoch: read(LEGACY.epoch, null),
    removals: list(LEGACY.removals),
  };
}

function removeLegacy() {
  try {
    Object.values(LEGACY).forEach((key) => localStorage.removeItem(key));
  } catch {
    // storage unavailable
  }
}

async function load() {
  db = typeof indexedDB === "undefined" ? null : await openDb();
  const found = db ? await readAll(db) : null;
  if (!found) db = null;

  let data;
  if (found?.meta) {
    data = fromSaved(found);
  } else {
    // First start with this version: take over the localStorage copy. That
    // copy may be missing videos (localStorage ran out of space while `since`
    // still moved on), so the room's library is downloaded once more; merging
    // is a union, so nothing is lost and anything missing comes back.
    if (found) fromSaved(found);
    const legacy = readLegacy();
    data = { ...legacy, since: db ? null : legacy.since };
    migrated = Boolean(db);
    if (db) dirty = true;
  }

  let next = data;
  for (const update of early) next = { ...next, ...update(next) };
  early = [];
  if (next !== data) dirty = Boolean(db);
  setState({ ...next, ready: true });
  if (dirty) scheduleFlush(0);
}

// ------------------------------------------------------------------- saving

/** The writes that bring IndexedDB from `saved` to `current`. */
function diff(current) {
  const { videos } = current;
  // Kept videos keep their place number, new ones are numbered after the last.
  // If the order changed some other way, everything is renumbered.
  let numbers = [];
  let nextN = saved.nextN;
  let last = 0;
  let inOrder = true;
  for (const video of videos) {
    const old = saved.byId.get(video.id.videoId);
    const n = old ? old.n : nextN++;
    if (n <= last) inOrder = false;
    last = n;
    numbers.push(n);
  }
  if (!inOrder) {
    numbers = videos.map((_, i) => i + 1);
    nextN = videos.length + 1;
  }

  const puts = [];
  const seen = new Set();
  videos.forEach((video, i) => {
    const id = video.id.videoId;
    if (seen.has(id)) return;
    seen.add(id);
    const old = saved.byId.get(id);
    if (!old || old.n !== numbers[i] || old.video !== video) puts.push({ id, n: numbers[i], video });
  });
  const deletes = [...saved.byId.keys()].filter((id) => !seen.has(id));

  const meta = {
    syncedIds: current.syncedIds,
    since: current.since,
    epoch: current.epoch,
    removals: current.removals,
  };
  const old = saved.meta;
  const metaChanged =
    !old ||
    old.syncedIds !== meta.syncedIds ||
    old.since !== meta.since ||
    old.epoch !== meta.epoch ||
    old.removals !== meta.removals;
  return { puts, deletes, meta: metaChanged ? meta : null, nextN };
}

function write({ puts, deletes, meta }) {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction([VIDEOS, META], "readwrite");
      const videosStore = tx.objectStore(VIDEOS);
      for (const { id, n, video } of puts) videosStore.put({ n, video }, id);
      for (const id of deletes) videosStore.delete(id);
      if (meta) tx.objectStore(META).put(meta, META_KEY);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

async function flush() {
  flushTimer = null;
  if (!db || !dirty || !state.ready) return;
  if (flushing) {
    // One save at a time: this one runs after the current one.
    await flushing;
    return flush();
  }
  dirty = false;
  const changes = diff(state);
  if (changes.puts.length === 0 && changes.deletes.length === 0 && !changes.meta) return;
  flushing = write(changes);
  const ok = await flushing;
  flushing = null;
  if (!ok) {
    // Try again later; the next save starts from what is really saved.
    dirty = true;
    scheduleFlush(FLUSH_MS * 10);
    return;
  }
  for (const { id, n, video } of changes.puts) saved.byId.set(id, { n, video });
  for (const id of changes.deletes) saved.byId.delete(id);
  if (changes.meta) saved.meta = changes.meta;
  saved.nextN = changes.nextN;
  if (migrated) {
    migrated = false;
    removeLegacy();
  }
  channel?.postMessage("saved");
}

function scheduleFlush(delay = FLUSH_MS) {
  if (!db) return;
  if (flushTimer !== null) clearTimeout(flushTimer);
  flushTimer = setTimeout(flush, delay);
}

// Another tab saved: read its copy, unless this tab has changes of its own to
// save (then this tab's save wins and tells the others).
channel?.addEventListener("message", async () => {
  if (!db || !state.ready || dirty || flushing) return;
  const found = await readAll(db);
  if (!found?.meta || dirty || flushing) return;
  setState({ ...fromSaved(found), ready: true });
});

if (typeof window !== "undefined") {
  // Leaving the page: save now rather than after the delay.
  window.addEventListener("pagehide", () => flush());
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) flush();
  });
}

// --------------------------------------------------------------------- API

/**
 * Changes the library: `change(state)` returns the fields to replace (any of
 * videos, syncedIds, since, epoch, removals). Never mutate the state.
 */
export function updateLibrary(change) {
  if (!state.ready) {
    early.push(change);
    return;
  }
  const fields = change(state);
  if (!fields) return;
  const next = { ...state, ...fields };
  if (Object.keys(fields).every((k) => fields[k] === state[k])) return;
  setState(next);
  dirty = true;
  scheduleFlush();
}

/** Empties the library and its sync state (leaving a room). */
export function resetLibrary() {
  generation += 1;
  // The old room's localStorage copy must not be taken over later either.
  removeLegacy();
  updateLibrary(() => ({ ...EMPTY }));
}

export const getLibraryState = () => state;
export const getLibraryGeneration = () => generation;

function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The whole library state; re-renders on every change. */
export function useLibraryState() {
  return useSyncExternalStore(subscribe, getLibraryState);
}

const getVideos = () => state.videos;

/** Only the videos; re-renders only when they change. */
export function useLibraryVideos() {
  return useSyncExternalStore(subscribe, getVideos);
}

if (typeof window !== "undefined") load();
