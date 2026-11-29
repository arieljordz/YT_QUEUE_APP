import { useState } from "react";
import { FaTrash } from "react-icons/fa";
import useLocalStorage from "../../hooks/useLocalStorage";
import useFeatureFlags from "../../hooks/useFeatureFlags";
import { clearLibrary } from "../../hooks/useLibrary";
import { useLibraryVideos } from "../../lib/libraryStore";
import { notify } from "../../lib/notify";

/**
 * Settings > Library > Clear library: deletes every video in the library (the
 * room's, for every device). Saved lists and playlists stay; playlists show
 * the videos as unavailable. Behind the "deleteAllButton" feature flag.
 */
export default function ClearLibrarySection() {
  const { flags } = useFeatureFlags();
  const [syncCode] = useLocalStorage("syncCode", "");
  const library = useLibraryVideos();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);

  if (!flags.deleteAllButton) return null;

  const count = library.length;
  const videos = count === 1 ? "video" : "videos";

  const clear = async () => {
    setBusy(true);
    const ok = await clearLibrary(syncCode);
    setBusy(false);
    if (ok) {
      setAsking(false);
      notify.library.deleted();
    } else {
      notify.library.deleteFailed();
    }
  };

  return (
    <section className="mt-4">
      <h3 className="fs-6 text-uppercase text-body-secondary mb-2">Clear library</h3>
      <p className="small text-body-secondary">
        Deletes every video in {syncCode ? "this room's library, on every device" : "the library in this browser"}.
        The saved lists above and your playlists stay. To delete only some videos, use Delete selected in the
        Library tab.
      </p>
      {!asking && (
        <button
          className="btn btn-outline-danger d-inline-flex align-items-center gap-2"
          onClick={() => setAsking(true)}
          disabled={count === 0}
        >
          <FaTrash aria-hidden="true" /> {count === 0 ? "The library is empty" : "Clear library…"}
        </button>
      )}
      {asking && (
        <div className="add-library-confirm is-danger" role="alert">
          <p className="mb-2 small">
            This deletes all <strong>{count}</strong> {videos} from the library. Playlists keep their place for
            them but show them as unavailable. It can&apos;t be undone.
          </p>
          <div className="d-flex gap-2 flex-wrap">
            <button className="btn btn-sm btn-danger d-inline-flex align-items-center gap-2" onClick={clear} disabled={busy}>
              {busy ? <span className="spinner-border spinner-border-sm" aria-hidden="true" /> : <FaTrash aria-hidden="true" />}
              {busy ? "Clearing…" : `Clear ${count} ${videos}`}
            </button>
            <button className="btn btn-sm btn-outline-secondary" onClick={() => setAsking(false)} disabled={busy}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
