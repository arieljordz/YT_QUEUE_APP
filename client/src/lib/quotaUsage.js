// Reports the YouTube quota units this browser's own calls spend (search,
// video lookups) to the server, which keeps today's ESTIMATE of the quota
// used (api/_quota.js). Units are gathered for a few seconds and sent in one
// request; whatever is left goes out when the page is hidden or closed.
// Locally (plain vite, no /api) the reports just fail, which is harmless.

const URL = "/api/catalog";
const FLUSH_MS = 4000;
const MAX_REPORT = 2000; // MAX_REPORT on the server

let pending = 0;
let exhausted = false;
let timer = null;
const listeners = new Set();

/** The next report's JSON body (null when there is nothing to report). */
function takeReport() {
  if (pending === 0 && !exhausted) return null;
  const units = Math.min(pending, MAX_REPORT);
  const report = JSON.stringify({ quotaUsed: units, exhausted: exhausted || undefined });
  pending -= units;
  exhausted = false;
  return report;
}

async function flush() {
  timer = null;
  const report = takeReport();
  if (!report) return;
  try {
    const res = await fetch(URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: report,
      keepalive: true,
    });
    if (res.ok && res.headers.get("content-type")?.includes("application/json")) {
      const state = await res.json();
      if (typeof state?.used === "number") listeners.forEach((fn) => fn(state));
    }
  } catch {
    // Offline or local dev: this estimate just misses these units.
  }
  if (pending > 0) schedule();
}

function schedule() {
  timer ??= setTimeout(flush, FLUSH_MS);
}

/** Counts `units` of YouTube quota spent by this browser. */
export function spendQuota(units) {
  pending += units;
  schedule();
}

/** YouTube answered 403: the quota is used up (the estimate then shows 0 left). */
export function quotaExhausted() {
  exhausted = true;
  schedule();
}

/** Calls `fn(state)` whenever a report comes back with the server's new estimate. */
export function onQuotaReport(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => {
    clearTimeout(timer);
    timer = null;
    const report = takeReport();
    if (report) navigator.sendBeacon?.(URL, new Blob([report], { type: "application/json" }));
  });
}
