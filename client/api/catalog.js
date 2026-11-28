/* global process */
// Vercel serverless function: video lists ("catalogs") that the user collects
// from YouTube (a channel, an artist, a search) and keeps in MongoDB, so they
// can be added to the library later without searching again.
//
// Every request needs a sync code. Imported lists are SHARED: every room sees
// the lists imported by any room and can add them to its library. Only the room
// that imported a list can delete its part of it. "My Searches" is private to
// the room that saved it.
//
// With the "shareSavedLists" feature flag off, a list belongs to the room that
// imported it: other rooms see it only after that room shares it (the list's
// Share switch in Add Library; the names are kept in rooms.sharedLists). A room
// always sees what it imported itself. Nothing is moved or deleted: every video
// keeps its `owner`, so turning the flag back on shows every list again, and
// turning it off again brings back each room's choices.
//
//   GET    /api/catalog               -> { catalogs: [{ name, count, mine, mineCount, others, sharing }] }
//                                        (count = distinct videos; mine = this room
//                                         imported part of it, mineCount of them;
//                                         others = other rooms' videos are in it;
//                                         sharing = this room shares its part)
//   GET    /api/catalog?name=X&ids=1  -> { ids }  (the list's distinct video ids)
//   GET    /api/catalog?name=X&after=N -> { videos: [...], next }  (up to 1,000 videos;
//                                        next = the `after` for the next page, or null)
//   DELETE /api/catalog?name=X        -> { deleted, remaining }  (this room's part only;
//                                        remaining = other rooms' videos left; needs the
//                                        "deleteListButton" feature flag)
//   POST   /api/catalog { share: { name, shared } } -> { name, sharing }  shares (or
//                                        stops sharing) this room's part of a list with the
//                                        other rooms; matters while "shareSavedLists" is off
//   POST   /api/catalog { save: video } -> adds one video to the "My Searches" list
//   POST   /api/catalog               -> collects ONE page (50) of YouTube
//          { name, channel?, channelId?, title?, pageToken?, offset?, any?, noShorts?, newest?, readOnly? }
//          channel = only videos of that channel (a name, @handle, link or id;
//          "Topic" channels are skipped, see resolveChannel); title = only videos whose title
//          contains all the words of this text (at least one of the two is needed);
//          any = also keep videos that can't play embedded;
//          noShorts = skip YouTube Shorts;
//          newest = newest first (search only; YouTube lists a channel newest first);
//          readOnly = save nothing, return the matching videos instead
//          -> { fetched, added + existing | videos, nextPageToken?, channelId?, channelTitle? }
//          (added = new to the list, put after its last video; existing = already
//           in the list, which keep their place: see saveVideos)
//   POST   /api/catalog { name, videos, offset } -> saves up to 500 videos read with
//          readOnly (a channel imported oldest first: the browser reads it to the end,
//          keeps the oldest ones and saves them in that order) -> { added, existing }
//     With a channel, the channel's uploads playlist is read: every upload,
//     newest first, 1 quota unit per page (+1 for the details lookup). Without
//     one, YouTube search is used: 100 units per page and about 500 results at most.
//     The browser calls POST repeatedly until it has enough videos, so no
//     single request runs long. Each collect answer also has `quota`: the
//     estimate below, with this page's units counted.
//
//   GET    /api/catalog?quota=1       -> { used, limit, exhausted, resetsAt }: an ESTIMATE
//                                        of today's YouTube quota use (see _quota.js)
//   POST   /api/catalog { quotaUsed, exhausted? } -> the same; the browser reports the
//                                        units its own YouTube calls spent (any room)
import { getAppFlags, requireSettingsAccess } from "./flags.js";
import { requireRoom } from "./_session.js";
import { MAX_REPORT, countingFetch, readUsage, recordUsage } from "./_quota.js";
import {
  SEARCHES_LIST,
  decodeEntities,
  CATALOG_OVERVIEW_INDEX,
  getRooms,
  getOverviewCache,
  getQuotaUsage,
  getSavedListVideos,
  savedListsChanged,
  isSearchesList,
  slimVideo,
} from "./_db.js";

const SEARCH_URL = "https://www.googleapis.com/youtube/v3/search";
const VIDEOS_URL = "https://www.googleapis.com/youtube/v3/videos";
const PLAYLIST_ITEMS_URL = "https://www.googleapis.com/youtube/v3/playlistItems";
const CHANNELS_URL = "https://www.googleapis.com/youtube/v3/channels";
// Shorts are up to 3 minutes long and vertical. The API has no "is a Short" flag.
const SHORT_MAX_SECONDS = 180;
const ALWAYS_SHORT_SECONDS = 60;
const MAX_VIDEOS = 8000; // the most videos one list holds
const LIST_PAGE_SIZE = 1000; // videos per GET ?name= response
const MAX_NAME = 60;
const SAVE_BATCH = 500; // videos per POST { name, videos }
const CHANNEL_ID = /^UC[\w-]{20,}$/;
const PAGE_TOKEN = /^[\w-]{1,200}$/;

const text = (value) => (typeof value === "string" ? value.trim() : "");
const cleanName = (value) => {
  const name = text(value);
  return name && name.length <= MAX_NAME ? name : null;
};

const squash = (value) => value.toLowerCase().replace(/\s+/g, " ").trim();

/** "New Found Glory,  Music Video ," -> ["new found glory", "music video"]. */
export function titleTerms(wanted) {
  return wanted.split(",").map(squash).filter(Boolean);
}

/**
 * True when the title matches `wanted`, ignoring case and extra spaces.
 * One term (no commas): the title contains every word of it, in any order.
 * Several terms ("New Found Glory, Music Video"): the title contains every
 * term as a phrase, in any order.
 */
export function titleMatches(title, wanted) {
  const haystack = squash(decodeEntities(title));
  const terms = titleTerms(wanted);
  const needles = terms.length === 1 ? terms[0].split(" ") : terms;
  return needles.every((needle) => haystack.includes(needle));
}

/** "PT1H2M5S" -> 3725. Returns null for live streams and anything unreadable. */
function parseIsoDuration(value) {
  const match = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(value ?? "");
  if (!match) return null;
  const [, d = 0, h = 0, m = 0, sec = 0] = match;
  const total = Number(d) * 86400 + Number(h) * 3600 + Number(m) * 60 + Number(sec);
  return total > 0 ? total : null;
}

/** True when a videos.list item looks like a YouTube Short. */
export function looksLikeShort(item) {
  const seconds = parseIsoDuration(item?.contentDetails?.duration);
  if (seconds === null || seconds > SHORT_MAX_SECONDS) return false;
  if (seconds <= ALWAYS_SHORT_SECONDS) return true;
  const width = Number(item?.player?.embedWidth);
  const height = Number(item?.player?.embedHeight);
  return width > 0 && height > width; // vertical
}

/**
 * Looks up up to 50 videos. Costs 1 quota unit. Returns { quota: true }, or
 * { details } (a Map id -> { embeddable, short }; videos that are private or
 * deleted are missing from it), or {} when the lookup failed.
 */
async function getDetails(fetchFn, apiKey, ids) {
  if (ids.length === 0) return { details: new Map() };
  const params = new URLSearchParams({
    part: "status,contentDetails,player",
    id: ids.slice(0, 50).join(","),
    maxWidth: "200", // makes YouTube send the player's width and height
    key: apiKey,
  });
  const res = await fetchFn(`${VIDEOS_URL}?${params}`);
  if (res.status === 403) return { quota: true };
  if (!res.ok) return {};
  const data = await res.json();
  const details = new Map();
  for (const item of data.items ?? []) {
    details.set(item.id, {
      embeddable: item.status?.embeddable !== false,
      short: looksLikeShort(item),
    });
  }
  return { details };
}

/** A playlistItems.list item in the same shape as a search result. */
function fromPlaylistItem(item) {
  const snippet = item?.snippet;
  return {
    id: { videoId: snippet?.resourceId?.videoId },
    snippet: {
      title: snippet?.title,
      channelTitle: snippet?.videoOwnerChannelTitle ?? snippet?.channelTitle,
      thumbnails: snippet?.thumbnails,
    },
  };
}

const fail = (status, error) => ({ status, body: { error } });

/** False when the "shareSavedLists" flag is off: lists are private unless their room shares them. */
const isShared = (flags) => flags?.shareSavedLists !== false;

const MAX_SHARED_LISTS = 500;

/**
 * Which lists each room shares: { mine: Set of this room's shared names,
 * others: Map otherRoomId -> [names] }. Only read while sharing is off.
 */
export async function readShares(rooms, owner) {
  const docs = await rooms
    .find({ sharedLists: { $exists: true, $ne: [] } }, { projection: { sharedLists: 1 } })
    .toArray();
  const mine = new Set();
  const others = new Map();
  for (const doc of docs) {
    const names = (doc.sharedLists ?? []).filter((n) => typeof n === "string" && !isSearchesList(n));
    if (doc._id === owner) names.forEach((n) => mine.add(n));
    else if (names.length > 0) others.set(doc._id, names);
  }
  return { mine, others };
}

/** The other rooms that share their part of the list `name`. */
const sharersOf = (shares, name) =>
  [...(shares?.others ?? [])].filter(([, names]) => names.includes(name)).map(([id]) => id);

/**
 * The overview (every list's name and counts) groups every video of every
 * visible list, so it is kept per room in saved_list_overview and reused while
 *  - nothing changed the saved lists since (the "version" token, which
 *    savedListsChanged replaces after every change),
 *  - it was made for the same visible lists (flags and shares are part of the key),
 *  - and it is younger than OVERVIEW_TTL_MS (in case a change was missed).
 */
const OVERVIEW_TTL_MS = 10 * 60 * 1000;

async function cachedOverview(cache, owner, key, compute) {
  if (!cache) return compute();
  const id = `overview:${owner}`;
  let version = null;
  try {
    // The token is read BEFORE computing: a change made meanwhile replaces it,
    // so what is computed here can never be taken for the newer state.
    const [versionDoc, hit] = await Promise.all([cache.findOne({ _id: "version" }), cache.findOne({ _id: id })]);
    version = versionDoc?.token ?? null;
    if (hit && hit.version === version && hit.key === key && Date.now() - hit.at < OVERVIEW_TTL_MS) {
      return hit.catalogs;
    }
  } catch (error) {
    console.error("reading the saved lists overview cache failed", error);
  }
  const catalogs = await compute();
  await cache
    .replaceOne({ _id: id }, { version, key, at: Date.now(), catalogs }, { upsert: true })
    .catch((error) => console.error("saving the saved lists overview cache failed", error));
  return catalogs;
}

export async function handleList(catalog, owner, query, flags, shares, { cache } = {}) {
  // Imported lists are visible to every room while sharing is on. While it is
  // off: this room's own lists, plus the lists other rooms chose to share.
  // "My Searches" is only ever visible to its own room.
  const shared = isShared(flags);
  const visible = shared
    ? { $or: [{ catalog: { $ne: SEARCHES_LIST } }, { owner }] }
    : {
        $or: [
          { owner },
          ...[...(shares?.others ?? [])].map(([room, names]) => ({ owner: room, catalog: { $in: names } })),
        ],
      };

  const name = cleanName(query?.name);
  if (!name) {
    // Only names and counts: sending every list's video ids made this response
    // grow with every import. The ids of one list come from ?name=X&ids=1.
    const key = JSON.stringify({ visible, mine: [...(shares?.mine ?? [])].sort() });
    const catalogs = await cachedOverview(cache, owner, key, async () => {
      const rows = await catalog
        .aggregate(
          [
            { $match: visible },
            // One row per distinct video of a list (two rooms may import the same one).
            {
              $group: {
                _id: { catalog: "$catalog", videoId: "$video.id.videoId" },
                mine: { $max: { $cond: [{ $eq: ["$owner", owner] }, 1, 0] } },
                others: { $max: { $cond: [{ $ne: ["$owner", owner] }, 1, 0] } },
              },
            },
            {
              $group: {
                _id: "$_id.catalog",
                count: { $sum: 1 },
                mineCount: { $sum: "$mine" },
                others: { $max: "$others" },
              },
            },
            { $sort: { _id: 1 } },
          ],
          // The catalog+videoId+owner index holds every field used here, so the
          // overview reads the small index entries, never the video documents.
          { allowDiskUse: true, hint: CATALOG_OVERVIEW_INDEX }
        )
        .toArray();
      return rows.map((r) => ({
        name: r._id,
        count: r.count,
        mine: r.mineCount > 0,
        mineCount: r.mineCount, // videos this room imported (what Delete removes)
        others: r.others === 1, // other rooms' videos are in it (shared with this room)
        // This room shares its part with the others (only meaningful while sharing is off).
        sharing: shared || (r.mineCount > 0 && Boolean(shares?.mine?.has(r._id))),
      }));
    });
    return { status: 200, body: { catalogs } };
  }

  const filter =
    name === SEARCHES_LIST
      ? { owner, catalog: name }
      : shared
        ? { catalog: name }
        : { catalog: name, owner: { $in: [owner, ...sharersOf(shares, name)] } };

  // Just the video ids of one list, so the browser can tell how much of it is
  // already in the library without downloading every video.
  if (query?.ids !== undefined) {
    const ids = await catalog.distinct("video.id.videoId", filter);
    return { status: 200, body: { ids } };
  }

  // Big lists come in pages: sending thousands of videos at once takes longer
  // than a function may run. `after` = how many documents were already sent.
  const after = Number(query?.after);
  const skip = Number.isInteger(after) && after > 0 ? Math.min(after, MAX_VIDEOS) : 0;
  const limit = Math.min(LIST_PAGE_SIZE, MAX_VIDEOS - skip);
  const docs =
    limit > 0
      ? await catalog
          .find(filter, { projection: { _id: 0, video: 1 } })
          .sort({ order: 1, _id: 1 })
          .skip(skip)
          .limit(limit)
          .toArray()
      : [];
  // Two rooms may have imported the same video into the same list.
  const seen = new Set();
  const videos = [];
  for (const doc of docs) {
    if (!seen.has(doc.video.id.videoId)) {
      seen.add(doc.video.id.videoId);
      videos.push(doc.video);
    }
  }
  const more = docs.length === limit && skip + limit < MAX_VIDEOS;
  return { status: 200, body: { videos, next: more ? skip + docs.length : null } };
}

export async function handleDelete(catalog, owner, query, flags, { rooms, shares } = {}) {
  // Deleting a saved list needs its feature flag (see flags.js) to be on.
  if (!flags?.deleteListButton) return fail(403, "Deleting saved lists is turned off");
  const name = cleanName(query?.name);
  if (!name) return fail(400, "Missing list name");
  const result = await catalog.deleteMany({ owner, catalog: name });
  // Nothing of this room's is left to share.
  if (rooms) await rooms.updateOne({ _id: owner }, { $pull: { sharedLists: name } });
  // Other rooms' part of the list stays: say how much (the part this room can
  // see), so the browser can tell the list was not removed for everyone.
  // Distinct videos, counted like the list counts them.
  let remaining = 0;
  if (!isSearchesList(name)) {
    const others = isShared(flags) ? { catalog: name } : { catalog: name, owner: { $in: sharersOf(shares, name) } };
    if (isShared(flags) || others.owner.$in.length > 0) {
      remaining = (await catalog.distinct("video.id.videoId", others)).length;
    }
  }
  return { status: 200, body: { deleted: result.deletedCount, remaining } };
}

/**
 * Shares (or stops sharing) this room's part of a list with the other rooms.
 * Only a list this room imported into can be shared; "My Searches" never is.
 */
export async function handleShare(catalog, rooms, owner, body) {
  const name = cleanName(body?.share?.name);
  const on = body?.share?.shared;
  if (!name || typeof on !== "boolean") return fail(400, "Invalid share request");
  if (isSearchesList(name)) return fail(400, `"${SEARCHES_LIST}" stays private to its room`);
  if (on) {
    if ((await catalog.countDocuments({ owner, catalog: name }, { limit: 1 })) === 0) {
      return fail(404, "Your room has no videos in this list");
    }
    const room = await rooms.findOne({ _id: owner }, { projection: { sharedLists: 1 } });
    const current = room?.sharedLists ?? [];
    if (!current.includes(name) && current.length >= MAX_SHARED_LISTS) {
      return fail(400, `A room can share at most ${MAX_SHARED_LISTS} lists`);
    }
    await rooms.updateOne({ _id: owner }, { $addToSet: { sharedLists: name } });
  } else {
    await rooms.updateOne({ _id: owner }, { $pull: { sharedLists: name } });
  }
  return { status: 200, body: { name, sharing: on } };
}

/** Calls a YouTube API. `fetchFn` is injectable for tests. */
async function youtubeGet(fetchFn, url, params) {
  const res = await fetchFn(`${url}?${new URLSearchParams(params)}`);
  if (res.status === 403) return { quota: true };
  if (res.status === 404) return { notFound: true };
  if (!res.ok) return { failed: true };
  return { data: await res.json() };
}
const youtubeSearch = (fetchFn, params) => youtubeGet(fetchFn, SEARCH_URL, params);

// YouTube's auto-generated music channels ("Artist - Topic"): their uploads
// list cannot be read, so importing one always gave 0 videos.
const isTopicChannel = (title) => /\s-\sTopic$/i.test(title ?? "");
// "Simple Plan", "SimplePlan" and "simple-plan" are the same name.
const sameName = (a, b) => {
  const squash = (s) => decodeEntities(s ?? "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  return squash(a) !== "" && squash(a) === squash(b);
};
const HANDLE = /^@[\w.-]{3,30}$/;

/** What the user typed in Channel: an id, a link, an @handle, or a name. */
export function parseChannelInput(text) {
  const link = /youtube\.com\/(?:channel\/(UC[\w-]{20,})|(@[\w.-]+))/i.exec(text);
  if (link) return link[1] ? { id: link[1] } : { handle: link[2] };
  if (CHANNEL_ID.test(text)) return { id: text };
  if (text.startsWith("@")) return { handle: text };
  return { name: text };
}

/** One channel by id or @handle (1 quota unit). */
async function getChannel(fetchFn, apiKey, by) {
  const found = await youtubeGet(fetchFn, CHANNELS_URL, { part: "snippet", ...by, key: apiKey });
  if (found.quota) return { quota: true };
  const item = found.data?.items?.[0];
  return item ? { id: item.id, title: item.snippet?.title } : {};
}

/**
 * Finds the channel to import: { id, title } or { error }.
 * - an id, a /channel/ link or an @handle is looked up exactly (1 unit);
 * - a name first tries the @handle spelled the same, kept only when the
 *   channel's name matches too (1 unit); otherwise a channel search (100 units)
 *   whose "Topic" channels are skipped and whose exact name match wins.
 */
async function resolveChannel(fetchFn, apiKey, input) {
  const quota = { error: fail(429, "quota") };
  const parsed = parseChannelInput(input);

  if (parsed.id || parsed.handle) {
    const found = await getChannel(
      fetchFn,
      apiKey,
      parsed.id ? { id: parsed.id } : { forHandle: parsed.handle }
    );
    if (found.quota) return quota;
    if (!found.id) return { error: fail(404, `No channel found for "${input}"`) };
    return found;
  }

  const handle = `@${parsed.name.replace(/\s+/g, "")}`;
  if (HANDLE.test(handle)) {
    const found = await getChannel(fetchFn, apiKey, { forHandle: handle });
    if (found.quota) return quota;
    if (found.id && sameName(found.title, parsed.name)) return found;
  }

  const search = await youtubeSearch(fetchFn, {
    part: "snippet",
    q: parsed.name,
    type: "channel",
    maxResults: "5",
    key: apiKey,
  });
  if (search.quota) return quota;
  if (search.failed || search.notFound) return { error: fail(502, "YouTube channel lookup failed") };
  const items = (search.data.items ?? []).map((item) => ({
    id: item.id?.channelId,
    title: item.snippet?.title,
  }));
  const usable = items.filter((c) => c.id && !isTopicChannel(c.title));
  if (usable.length === 0) {
    if (items.length > 0) {
      return {
        error: fail(
          404,
          `Only "${items[0].title}" was found: an auto-generated YouTube channel whose videos ` +
            `cannot be listed. Enter the artist's own channel name or @handle instead.`
        ),
      };
    }
    return { error: fail(404, `No channel found for "${input}"`) };
  }
  return usable.find((c) => sameName(c.title, parsed.name)) ?? usable[0];
}

/** Saves one video the user searched for and queued into the "My Searches" list. */
export async function handleSaveSearched(catalog, owner, body) {
  const video = slimVideo(body?.save);
  if (!video) return fail(400, "Invalid video");
  await catalog.updateOne(
    { _id: `${owner}:${SEARCHES_LIST}:${video.id.videoId}` },
    {
      $set: { owner, catalog: SEARCHES_LIST, video },
      // Keeps its place if the same video is queued again.
      $setOnInsert: { order: Date.now() },
    },
    { upsert: true }
  );
  return { status: 200, body: { saved: true } };
}

export async function handleCollect(catalog, owner, body, { apiKey, fetchFn = fetch }) {
  const name = cleanName(body?.name);
  if (!name) return fail(400, `Give the list a name (up to ${MAX_NAME} characters)`);
  if (isSearchesList(name)) {
    return fail(400, `"${SEARCHES_LIST}" is reserved for videos you search and queue. Pick another name.`);
  }

  const rawTitle = text(body?.title);
  const title = titleTerms(rawTitle).length ? rawTitle : ""; // "," alone is no filter
  const channel = text(body?.channel);
  let channelId = CHANNEL_ID.test(text(body?.channelId)) ? text(body.channelId) : "";
  if (!title && !channel && !channelId) return fail(400, "Enter a channel, a title, or both");

  const offset = Number.isInteger(body?.offset) && body.offset >= 0 ? body.offset : 0;
  if (offset >= MAX_VIDEOS) return fail(400, "That list is full");
  const pageToken = PAGE_TOKEN.test(text(body?.pageToken)) ? text(body.pageToken) : "";
  if (!apiKey) return fail(500, "The YouTube API key is not configured on the server");

  // Turn a channel name, @handle or link into its id the first time (the
  // browser passes the id back after).
  let channelTitle;
  if (!channelId && channel) {
    const found = await resolveChannel(fetchFn, apiKey, channel);
    if (found.error) return found.error;
    channelId = found.id;
    channelTitle = found.title;
  }

  const embeddableOnly = body?.any !== true;
  const noShorts = body?.noShorts === true;

  let result;
  let items;
  if (channelId) {
    // Every channel's uploads playlist id is its channel id with "UU" for "UC".
    const params = {
      part: "snippet",
      playlistId: `UU${channelId.slice(2)}`,
      maxResults: "50",
      key: apiKey,
    };
    if (pageToken) params.pageToken = pageToken;
    result = await youtubeGet(fetchFn, PLAYLIST_ITEMS_URL, params);
    if (result.notFound) {
      // On the first page this is not "0 videos": the channel has no uploads
      // list YouTube will share. Say so instead of saving nothing in silence.
      if (!pageToken) {
        return fail(
          404,
          `YouTube has no uploads to list for ${channelTitle ? `"${channelTitle}"` : "that channel"}. ` +
            `It has no public videos, or it is an auto-generated "Topic" channel. ` +
            `Enter the artist's own channel name or @handle instead.`
        );
      }
      result = { data: {} };
    }
    items = (result.data?.items ?? []).map(fromPlaylistItem);
  } else {
    const params = { part: "snippet", type: "video", maxResults: "50", key: apiKey };
    // Helps YouTube find them; the title check below is the real filter.
    params.q = titleTerms(title).join(" ");
    if (embeddableOnly) params.videoEmbeddable = "true";
    if (body?.newest === true) params.order = "date";
    if (pageToken) params.pageToken = pageToken;
    result = await youtubeSearch(fetchFn, params);
    items = result.data?.items ?? [];
  }
  if (result.quota) return fail(429, "quota");
  if (result.failed || result.notFound) return fail(502, "YouTube request failed");

  // Search already filtered embeddable videos; the playlist did not.
  let details = null;
  if (noShorts || (channelId && embeddableOnly)) {
    const ids = items.map((item) => item?.id?.videoId).filter(Boolean);
    const lookup = await getDetails(fetchFn, apiKey, ids);
    if (lookup.quota) return fail(429, "quota");
    details = lookup.details ?? null; // a failed lookup keeps every video
  }

  const kept = [];
  items.forEach((item) => {
    const video = slimVideo(item);
    if (!video) return;
    if (details) {
      const info = details.get(video.id.videoId);
      if (!info) return; // private or deleted
      if (noShorts && info.short) return;
      if (channelId && embeddableOnly && !info.embeddable) return;
    }
    // Only videos whose own title contains the text (YouTube also matches descriptions).
    if (title && !titleMatches(video.snippet.title, title)) return;
    kept.push(video);
  });

  const page = {
    fetched: items.length,
    nextPageToken: result.data.nextPageToken,
    channelId: channelId || undefined,
    channelTitle,
  };
  // Read only: the matching videos go back to the browser, which picks the
  // ones to keep and saves them with POST { name, videos } (oldest first).
  if (body?.readOnly === true) return { status: 200, body: { ...page, videos: kept } };

  const saved = await saveVideos(catalog, owner, name, kept);
  return { status: 200, body: { ...page, ...saved } };
}

/**
 * Saves videos into this room's list `name` and returns { added, existing }:
 * how many were new and how many the list already had. A video already in the
 * list keeps its place (only its title and thumbnails are refreshed); new ones
 * go after the list's last video, in the order given. So importing into the
 * same list again never duplicates a video nor reshuffles the list.
 */
async function saveVideos(catalog, owner, name, videos) {
  // The same video twice in one batch counts once.
  const byId = new Map(videos.map((v) => [`${owner}:${name}:${v.id.videoId}`, v]));
  if (byId.size === 0) return { added: 0, existing: 0 };

  const ids = [...byId.keys()];
  const [found, last] = await Promise.all([
    catalog.find({ _id: { $in: ids } }, { projection: { _id: 1 } }).toArray(),
    catalog
      .find({ owner, catalog: name }, { projection: { order: 1 } })
      .sort({ order: -1 })
      .limit(1)
      .toArray(),
  ]);
  const already = new Set(found.map((d) => d._id));
  let next = Number.isFinite(last[0]?.order) ? last[0].order + 1 : 0;

  await catalog.bulkWrite(
    ids.map((_id) => {
      const update = { $set: { owner, catalog: name, video: byId.get(_id) } };
      // Only a new video gets a place: an existing one keeps the one it has.
      if (!already.has(_id)) update.$setOnInsert = { order: next++ };
      return { updateOne: { filter: { _id }, update, upsert: true } };
    })
  );
  return { added: ids.length - already.size, existing: already.size };
}

/**
 * POST { name, videos, offset }: saves videos the browser already read with
 * readOnly pages (an oldest-first channel import), SAVE_BATCH at a time.
 */
export async function handleSaveList(catalog, owner, body) {
  const name = cleanName(body?.name);
  if (!name) return fail(400, `Give the list a name (up to ${MAX_NAME} characters)`);
  if (isSearchesList(name)) {
    return fail(400, `"${SEARCHES_LIST}" is reserved for videos you search and queue. Pick another name.`);
  }
  if (!Array.isArray(body.videos) || body.videos.length > SAVE_BATCH) {
    return fail(400, `Send up to ${SAVE_BATCH} videos at a time`);
  }
  const offset = Number.isInteger(body?.offset) && body.offset >= 0 ? body.offset : 0;
  if (offset + body.videos.length > MAX_VIDEOS) return fail(400, "That list is full");
  const videos = body.videos.map(slimVideo).filter(Boolean);
  return { status: 200, body: await saveVideos(catalog, owner, name, videos) };
}

export default async function handler(req, res) {
  try {
    const owner = await requireRoom(req);
    if (!owner) return res.status(401).json({ error: "Not in a room" });
    const catalog = await getSavedListVideos(); // its indexes: prepareDatabase in _db.js

    // Saving a searched video is part of normal use. Everything else (listing,
    // importing and deleting lists) is in Settings and needs the admin sign-in,
    // unless the "settingsPassword" flag is off.
    // So is reporting the quota a search spent.
    if (req.method === "POST" && req.body?.quotaUsed !== undefined) {
      const units = Number(req.body.quotaUsed);
      if (!Number.isInteger(units) || units < 0 || units > MAX_REPORT) {
        return res.status(400).json({ error: "Invalid quota report" });
      }
      const state = await recordUsage(await getQuotaUsage(), units, req.body.exhausted === true);
      return res.status(200).json(state ?? {});
    }
    const saving = req.method === "POST" && req.body?.save !== undefined;
    if (!saving && !(await requireSettingsAccess(req))) {
      return res.status(401).json({ error: "Sign in as admin first.", adminRequired: true });
    }

    // Which lists the rooms share only matters while the "shareSavedLists" flag is off.
    const sharing = async () => {
      const flags = await getAppFlags();
      const rooms = await getRooms();
      return { flags, rooms, shares: isShared(flags) ? null : await readShares(rooms, owner) };
    };

    let result;
    if (req.method === "GET" && req.query?.quota !== undefined) {
      return res.status(200).json(await readUsage(await getQuotaUsage()));
    } else if (req.method === "GET") {
      const { flags, shares } = await sharing();
      result = await handleList(catalog, owner, req.query, flags, shares, { cache: await getOverviewCache() });
    } else if (req.method === "DELETE") {
      const { flags, rooms, shares } = await sharing();
      result = await handleDelete(catalog, owner, req.query, flags, { rooms, shares });
    }
    else if (req.method === "POST") {
      const apiKey = process.env.YT_API_KEY || process.env.VITE_YT_API_KEY;
      if (req.body?.share !== undefined) result = await handleShare(catalog, await getRooms(), owner, req.body);
      else if (req.body?.save !== undefined) result = await handleSaveSearched(catalog, owner, req.body);
      else if (req.body?.videos !== undefined) result = await handleSaveList(catalog, owner, req.body);
      else {
        // Every YouTube call this page makes is counted into today's estimate.
        const counter = countingFetch();
        result = await handleCollect(catalog, owner, req.body, { apiKey, fetchFn: counter.fetch });
        if (counter.units > 0) {
          const quota = await recordUsage(await getQuotaUsage(), counter.units, counter.exhausted);
          if (quota) result = { ...result, body: { ...result.body, quota } };
        }
      }
    } else {
      res.setHeader("Allow", "GET, POST, DELETE");
      return res.status(405).json({ error: "Method not allowed" });
    }
    // Anything but reading (or a read-only YouTube page) may have changed the lists.
    if (req.method !== "GET" && result.status < 400 && req.body?.readOnly !== true) {
      await savedListsChanged(await getOverviewCache());
    }
    return res.status(result.status).json(result.body);
  } catch (error) {
    console.error("catalog request failed", error);
    return res.status(500).json({ error: "Could not reach the database" });
  }
}
