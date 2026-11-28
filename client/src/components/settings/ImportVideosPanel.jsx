import { useState, useRef, useEffect, useCallback } from "react";
import { ProgressBar } from "react-bootstrap";
import { notify } from "../../lib/notify";
import { FaDownload, FaStop } from "react-icons/fa";
import useLocalStorage from "../../hooks/useLocalStorage";
import { onQuotaReport } from "../../lib/quotaUsage";
import QuotaMeter from "./QuotaMeter";
import {
  CatalogError,
  collectPage,
  getQuotaEstimate,
  isSearchesList,
  SAVE_BATCH,
  saveListVideos,
  SEARCHES_LIST,
} from "../../api/catalog";

// A list holds at most 8,000 videos (MAX_VIDEOS on the server).
const ALL = 8000;
// A channel is read from its uploads playlist: every upload, 2 quota units per 50.
const CHANNEL_OPTIONS = [100, 250, 500, 1000, 2000, ALL];
const CHANNEL_MAX_PAGES = ALL / 50;
// Without a channel, YouTube search is used: 100 units per 50, and it usually
// gives about 500 results at most. "All videos" reads it until it has no more,
// with a cap so one import never spends more than 2,000 of the 10,000 daily units.
const SEARCH_OPTIONS = [100, 250, 500, ALL];
const SEARCH_MAX_PAGES = 10;
const SEARCH_ALL_MAX_PAGES = 20;

// Finding the channel: an id, a link or an @handle is 1 unit; a name may need a
// channel search too (100 more).
const findChannelCost = (text) =>
  /^@|youtube\.com\/|^UC[\w-]{20,}$/i.test(text) ? 1 : 101;

/**
 * What an import would cost in quota units (see the server's handleCollect):
 * a channel page is 1 unit, a search page 100, plus 1 for the details lookup
 * that filters Shorts (and, for a channel, videos that can't play embedded).
 */
function importCost({ channel, limit, maxPages, embeddableOnly, skipShorts, oldestFirst }) {
  if (channel) {
    const perPage = 1 + (skipShorts || embeddableOnly ? 1 : 0);
    const find = findChannelCost(channel);
    if (oldestFirst) return { min: perPage + find, perFifty: perPage };
    return { min: Math.ceil(limit / 50) * perPage + find };
  }
  const perPage = 100 + (skipShorts ? 1 : 0);
  return { min: perPage, max: maxPages * perPage };
}

/**
 * Menu > Import Videos: collect videos from a YouTube channel or search into a
 * named list stored in the database. (Add Library puts a list into the library.)
 */
export default function ImportVideosPanel() {
  const [syncCode] = useLocalStorage("syncCode", "");

  const [channel, setChannel] = useState("");
  const [title, setTitle] = useState("");
  const [customName, setCustomName] = useState(null); // null = follow channel / search text
  const [max, setMax] = useState(500);
  const [embeddableOnly, setEmbeddableOnly] = useState(true);
  const [skipShorts, setSkipShorts] = useState(true);
  const [newestFirst, setNewestFirst] = useState(true);

  const [busy, setBusy] = useState(false);
  // phase "reading" (oldest first: the whole channel is read before saving) or
  // "saving"; checked / found count the uploads read and matched while reading.
  const [progress, setProgress] = useState({ phase: "saving", saved: 0, added: 0, target: 0, checked: 0, found: 0 });
  // The YouTube channel the import reads, once the server has found it.
  const [channelFound, setChannelFound] = useState(null);
  const cancelRef = useRef(false);
  // Today's YouTube quota estimate (see QuotaMeter).
  const [quota, setQuota] = useState(null);

  const loadQuota = useCallback(() => {
    getQuotaEstimate()
      .then(setQuota)
      .catch((err) => setQuota(err?.code === "unavailable" ? "unavailable" : "error"));
  }, []);
  useEffect(() => {
    if (!syncCode) return undefined;
    loadQuota();
    // Searches made meanwhile (in this browser) update it too.
    return onQuotaReport(setQuota);
  }, [syncCode, loadQuota]);

  const hasChannel = Boolean(channel.trim());
  const maxOptions = hasChannel ? CHANNEL_OPTIONS : SEARCH_OPTIONS;
  const limit = Math.min(max, maxOptions[maxOptions.length - 1]);
  // YouTube lists a channel's uploads newest first only: oldest first means
  // reading the whole channel, then keeping its oldest videos.
  const oldestFirst = hasChannel && !newestFirst;
  const maxPagesFor = (all) =>
    hasChannel ? CHANNEL_MAX_PAGES : all ? SEARCH_ALL_MAX_PAGES : SEARCH_MAX_PAGES;
  const cost =
    channel.trim() || title.trim()
      ? importCost({
          channel: channel.trim(),
          limit,
          maxPages: maxPagesFor(limit === ALL),
          embeddableOnly,
          skipShorts,
          oldestFirst,
        })
      : null;
  const listName = customName ?? (channel.trim() || title.trim());
  const reservedName = isSearchesList(listName);
  const canStart =
    Boolean(listName && (channel.trim() || title.trim())) && !reservedName && !busy;

  if (!syncCode) {
    return (
      <div className="alert alert-info mb-0">
        Imported lists are saved in the database under your sync code. Turn on
        sync first (Library tab), then come back here.
      </div>
    );
  }

  const startImport = async () => {
    cancelRef.current = false;
    setBusy(true);
    setProgress({ phase: oldestFirst ? "reading" : "saving", saved: 0, added: 0, target: limit, checked: 0, found: 0 });
    setChannelFound(null);

    const maxPages = maxPagesFor(limit === ALL);
    let pages = 0;
    // saved = matching videos saved this import (what "Up to" counts);
    // added = those new to the list, existing = those it already had.
    let saved = 0;
    let added = 0;
    let existing = 0;
    let checked = 0;
    let pageToken;
    let channelId;
    let channelTitle;
    // Oldest first: every match, as YouTube lists them (newest first).
    const matched = [];
    try {
      // Keep reading pages until enough videos matched (oldest first: until the
      // channel's last upload), YouTube has no more, or the page cap.
      while ((oldestFirst || saved < limit) && pages < maxPages && !cancelRef.current) {
        const page = await collectPage({
          name: listName,
          channel: channelId ? undefined : channel.trim(),
          channelId,
          title: title.trim(),
          pageToken,
          offset: saved,
          any: !embeddableOnly,
          noShorts: skipShorts,
          newest: !hasChannel && newestFirst,
          readOnly: oldestFirst || undefined,
        });
        pages += 1;
        if (page.quota) setQuota(page.quota);
        checked += page.fetched;
        channelId = page.channelId ?? channelId;
        if (page.channelTitle && !channelTitle) {
          channelTitle = page.channelTitle;
          setChannelFound(channelTitle);
        }
        pageToken = page.nextPageToken;
        if (oldestFirst) {
          matched.push(...(page.videos ?? []));
          setProgress((p) => ({ ...p, checked, found: matched.length }));
        } else {
          added += page.added ?? 0;
          existing += page.existing ?? 0;
          saved = added + existing;
          setProgress((p) => ({ ...p, saved, added }));
        }
        if (!pageToken || page.fetched === 0) break;
      }

      if (oldestFirst) {
        // Stopped before the end: the oldest uploads were never reached.
        if (cancelRef.current) {
          notify.import.stoppedEarly();
          return;
        }
        // The oldest `limit` matches, oldest first, saved in batches.
        const chosen = matched.slice(-limit).reverse();
        setProgress((p) => ({ ...p, phase: "saving", saved: 0, added: 0, target: chosen.length }));
        for (let i = 0; i < chosen.length; i += SAVE_BATCH) {
          const batch = await saveListVideos(listName, chosen.slice(i, i + SAVE_BATCH), i);
          added += batch.added ?? 0;
          existing += batch.existing ?? 0;
          saved = added + existing;
          setProgress((p) => ({ ...p, saved, added }));
        }
      }
      notify.import.saved(added, existing, listName, channelTitle);
    } catch (err) {
      notify.import.failed(err, err instanceof CatalogError ? added : 0);
    } finally {
      setBusy(false);
      loadQuota(); // a failed page (quota used up) did not return its count
    }
  };

  return (
    <div>
      <div className="row g-2">
        <div className="col-sm-6">
          <label className="form-label small mb-1" htmlFor="imp-channel">
            Channel <span className="text-muted">(optional)</span>
          </label>
          <input
            id="imp-channel"
            className="form-control"
            placeholder="e.g. Atomic Karaoke or @atomickaraoke"
            value={channel}
            onChange={(e) => setChannel(e.target.value)}
            disabled={busy}
          />
        </div>
        <div className="col-sm-6">
          <label className="form-label small mb-1" htmlFor="imp-title">
            Title <span className="text-muted">(optional)</span>
          </label>
          <input
            id="imp-title"
            className="form-control"
            placeholder="e.g. Karaoke, or Artist, Music Video"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            disabled={busy}
          />
        </div>
        <div className="col-7 col-sm-6">
          <label className="form-label small mb-1" htmlFor="imp-name">
            Save as (list name)
          </label>
          <input
            id="imp-name"
            className="form-control"
            maxLength={60}
            value={listName}
            onChange={(e) => setCustomName(e.target.value)}
            disabled={busy}
          />
          {reservedName && (
            <div className="form-text text-danger">
              "{SEARCHES_LIST}" is reserved for videos you search and queue. Pick another name.
            </div>
          )}
        </div>
        <div className="col-5 col-sm-6">
          <label className="form-label small mb-1" htmlFor="imp-max">
            Up to
          </label>
          <select
            id="imp-max"
            className="form-select"
            value={limit}
            onChange={(e) => setMax(Number(e.target.value))}
            disabled={busy}
          >
            {maxOptions.map((n) => (
              <option key={n} value={n}>
                {n === ALL ? "All videos" : `${n.toLocaleString()} videos`}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="form-check mt-2">
        <input
          id="imp-embed"
          type="checkbox"
          className="form-check-input"
          checked={embeddableOnly}
          onChange={(e) => setEmbeddableOnly(e.target.checked)}
          disabled={busy}
        />
        <label className="form-check-label small" htmlFor="imp-embed">
          Only videos that can play in the player tab
        </label>
      </div>
      <div className="form-check">
        <input
          id="imp-shorts"
          type="checkbox"
          className="form-check-input"
          checked={skipShorts}
          onChange={(e) => setSkipShorts(e.target.checked)}
          disabled={busy}
        />
        <label className="form-check-label small" htmlFor="imp-shorts">
          Leave out YouTube Shorts
        </label>
      </div>
      <div className="form-check">
        <input
          id="imp-newest"
          type="checkbox"
          className="form-check-input"
          checked={newestFirst}
          onChange={(e) => setNewestFirst(e.target.checked)}
          disabled={busy}
        />
        <label className="form-check-label small" htmlFor="imp-newest">
          Newest uploads first
          {!newestFirst && (
            <span className="text-muted">
              {hasChannel ? " (off: the oldest first)" : " (off: the most relevant first)"}
            </span>
          )}
        </label>
      </div>
      <div className="form-text">
        Fill in a channel, a title, or both. A channel can be its name, its
        @handle or a link to it; the @handle is the surest. With a title, only
        videos whose own title contains those words are saved; separate phrases
        with commas (e.g. "New Found Glory, Music Video") to require each one.{" "}
        {oldestFirst
          ? "Oldest first: YouTube lists a channel newest first only, so the whole channel is read before anything is saved (about 2 of YouTube's 10,000 free daily units per 50 uploads), then its oldest videos are kept."
          : hasChannel
          ? "A channel is read newest first until enough videos are saved: each 50 videos checked use about 2 of YouTube's 10,000 free daily units."
          : limit === ALL
          ? "Without a channel, YouTube search is used: each 50 videos checked use 100 of YouTube's 10,000 free daily units. All videos reads it until YouTube has no more results (usually about 500), never more than 1,000 checked: up to 2,000 units."
          : "Without a channel, YouTube search is used: each 50 videos checked use 100 of YouTube's 10,000 free daily units, and at most 500 are checked per import."}
      </div>

      <QuotaMeter quota={quota} cost={busy ? null : cost} />

      <div className="d-flex gap-2 mt-3">
        <button
          className="btn btn-primary d-flex align-items-center justify-content-center gap-2 flex-grow-1 flex-sm-grow-0"
          onClick={startImport}
          disabled={!canStart}
        >
          <FaDownload /> {busy ? "Importing…" : "Import from YouTube"}
        </button>
        {busy && (
          <button
            className="btn btn-outline-secondary d-flex align-items-center gap-2"
            onClick={() => (cancelRef.current = true)}
          >
            <FaStop /> Stop
          </button>
        )}
      </div>
      {busy && (
        <>
          {/* The count goes under the bar: inside it, a short bar cut it off. */}
          {/* While reading oldest first the total is unknown: a moving bar. */}
          <ProgressBar
            className="mt-3"
            now={
              progress.phase === "reading"
                ? 100
                : Math.min(100, (progress.saved / Math.max(1, progress.target)) * 100)
            }
            striped={progress.phase === "reading"}
            animated={progress.phase === "reading"}
            aria-label="Import progress"
          />
          <div className="form-text" aria-live="polite">
            {progress.phase === "reading"
              ? `Reading the uploads: ${progress.checked.toLocaleString()} checked, ` +
                `${progress.found.toLocaleString()} match`
              : `${progress.saved.toLocaleString()} of up to ${progress.target.toLocaleString()} saved` +
                (progress.saved > (progress.added ?? progress.saved)
                  ? ` (${(progress.added ?? 0).toLocaleString()} new)`
                  : "")}
            {channelFound && (
              <>
                {" "}· from <strong>{channelFound}</strong>
              </>
            )}
          </div>
        </>
      )}

      <div className="form-text mt-3">
        Saved lists are added to your library from the Add Library tab.
      </div>
    </div>
  );
}
