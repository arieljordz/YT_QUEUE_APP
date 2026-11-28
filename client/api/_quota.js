/* global process */
// An ESTIMATE of how much of the YouTube Data API's daily quota is used.
//
// YouTube never tells how much quota is left: a request just fails with 403
// once it is used up. So the app counts what it spends itself, in api_quota
// (one document per day, { _id: "2026-11-28", units, exhausted?, at }):
//   - the server's own calls (Import Videos) through countingFetch below;
//   - the browser's calls (search, video lookups), which it reports with
//     POST /api/catalog { quotaUsed } (see src/lib/quotaUsage.js).
// Anything else using the same API key is not seen. Google resets the quota
// at midnight Pacific time, so a "day" here is a Pacific day.

export const DAILY_LIMIT = Number(process.env.YT_QUOTA_LIMIT) || 10000;
const TIME_ZONE = "America/Los_Angeles";
// The most units one report from the browser may add (a few searches' worth).
export const MAX_REPORT = 2000;

/** What one YouTube Data API call costs: search.list is 100, the reads used here 1. */
export const costOf = (url) => (String(url).includes("/youtube/v3/search") ? 100 : 1);

function pacificParts(now) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  return Object.fromEntries(parts.map((p) => [p.type, p.value]));
}

/** "2026-11-28": the Pacific day `now` falls in (the quota's day). */
export function quotaDay(now = new Date()) {
  const p = pacificParts(now);
  return `${p.year}-${p.month}-${p.day}`;
}

/** When the quota resets next (midnight Pacific), as epoch ms. */
export function nextReset(now = new Date()) {
  const p = pacificParts(now);
  const intoDay = (Number(p.hour) * 3600 + Number(p.minute) * 60 + Number(p.second)) * 1000;
  // Off by an hour on the two days the clocks change; fine for an estimate.
  return now.getTime() - (now.getTime() % 1000) - intoDay + 24 * 3600 * 1000;
}

/** The state the browser shows: { used, limit, exhausted, resetsAt }. */
export function quotaState(doc, now = new Date()) {
  return {
    used: doc?.units ?? 0,
    limit: DAILY_LIMIT,
    exhausted: Boolean(doc?.exhausted),
    resetsAt: nextReset(now),
  };
}

/**
 * Wraps fetch so every YouTube call is counted: `units` (spent so far) and
 * `exhausted` (YouTube answered 403, i.e. the quota is used up).
 */
export function countingFetch(fetchFn = fetch) {
  const counter = {
    units: 0,
    exhausted: false,
    fetch: async (url, ...rest) => {
      counter.units += costOf(url);
      const res = await fetchFn(url, ...rest);
      if (res.status === 403) counter.exhausted = true;
      return res;
    },
  };
  return counter;
}

/** Adds `units` to today's tally and returns the new state. Never throws. */
export async function recordUsage(collection, units, exhausted = false, now = new Date()) {
  try {
    const update = { $inc: { units: Math.max(0, Math.round(units)) }, $set: { at: now } };
    if (exhausted) update.$set.exhausted = true;
    const doc = await collection.findOneAndUpdate({ _id: quotaDay(now) }, update, {
      upsert: true,
      returnDocument: "after",
    });
    return quotaState(doc, now); // the driver (6+) returns the document itself
  } catch (error) {
    console.error("recording the YouTube quota used failed", error);
    return null;
  }
}

export async function readUsage(collection, now = new Date()) {
  return quotaState(await collection.findOne({ _id: quotaDay(now) }), now);
}
