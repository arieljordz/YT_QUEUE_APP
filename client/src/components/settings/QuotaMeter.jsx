import { ProgressBar } from "react-bootstrap";

// Where Google shows the real figure (YouTube's API never reports what is left).
const CONSOLE_URL = "https://console.cloud.google.com/apis/api/youtube.googleapis.com/quotas";

function untilReset(resetsAt) {
  const minutes = Math.max(0, Math.round((resetsAt - Date.now()) / 60000));
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h} h ${m} min` : `${m} min`;
}

/**
 * This month's use. YouTube has no monthly quota (only the daily one), so this
 * is a total, not something that runs out. `month` is { month: "2026-11",
 * used, days }; days = the days with a count (counting started when this
 * meter was added, so the first month may be partial).
 */
function MonthLine({ month }) {
  const [year, m] = month.month.split("-").map(Number);
  const name = new Date(Date.UTC(year, m - 1, 15)).toLocaleString(undefined, { month: "long", timeZone: "UTC" });
  const average = month.days > 0 ? Math.round(month.used / month.days) : 0;
  return (
    <div className="mt-1">
      This month ({name}): <strong>{month.used.toLocaleString()}</strong> units used
      {month.days > 0 && (
        <span className="text-muted">
          {" "}· {month.days} {month.days === 1 ? "day" : "days"} counted, ~{average.toLocaleString()} a day
        </span>
      )}
    </div>
  );
}

/**
 * Today's YouTube quota, as estimated by the app (api/_quota.js), and what the
 * import about to start would cost. `quota` is { used, limit, exhausted,
 * resetsAt }, null while loading, "error", or "unavailable" (local dev, no /api).
 * `cost` is { min, max?, perFifty? } in units, or null.
 */
export default function QuotaMeter({ quota: state, cost }) {
  const failed = state === "error";
  const quota = failed ? null : state;
  if (quota === "unavailable") {
    return (
      <div className="form-text mt-3">
        The YouTube quota estimate is shown on the deployed site.
      </div>
    );
  }

  const left = quota ?(quota.exhausted ? 0 : Math.max(0, quota.limit - quota.used)) : null;
  const leftShare = quota ? (left / quota.limit) * 100 : 100;
  const variant = leftShare <= 10 ? "danger" : leftShare <= 30 ? "warning" : "success";
  const tooMuch = quota && cost && cost.min > left;

  return (
    <div className="border rounded p-2 mt-3 small" aria-live="polite">
      <div className="d-flex justify-content-between flex-wrap gap-1">
        <span className="fw-semibold">YouTube quota left today</span>
        <span className="text-muted">estimate · the limit is daily</span>
      </div>
      {quota ? (
        <>
          <ProgressBar
            className="my-1"
            style={{ height: 8 }}
            now={leftShare}
            variant={variant}
            aria-label="YouTube quota left today (estimate)"
          />
          <div>
            {quota.exhausted ? (
              <span className="text-danger">
                Used up: YouTube refused a request today.
              </span>
            ) : (
              <>
                ~<strong>{left.toLocaleString()}</strong> of {quota.limit.toLocaleString()} units
              </>
            )}{" "}
            <span className="text-muted">· resets in {untilReset(quota.resetsAt)} (midnight Pacific)</span>
          </div>
        </>
      ) : (
        <div className="text-muted my-1">{failed ? "Could not load the estimate right now." : "Loading…"}</div>
      )}
      {quota?.month && <MonthLine month={quota.month} />}
      {cost && (
        <div className={tooMuch ? "text-danger mt-1" : "mt-1"}>
          {cost.perFifty
            ? `This import reads the whole channel: about ${cost.perFifty} units per 50 uploads` +
              (cost.min > cost.perFifty ? `, plus up to ${(cost.min - cost.perFifty).toLocaleString()} to find the channel.` : ".")
            : cost.max
              ? `This import: up to ${cost.max.toLocaleString()} units.`
              : `This import: at least ~${cost.min.toLocaleString()} units (more if many videos are left out).`}
          {tooMuch && " That is more than the estimate says is left."}
        </div>
      )}
      <div className="text-muted mt-1">
        Counted by this app; other uses of the same API key are not seen.{" "}
        <a href={CONSOLE_URL} target="_blank" rel="noreferrer">
          Exact figure in Google Cloud
        </a>
      </div>
    </div>
  );
}
