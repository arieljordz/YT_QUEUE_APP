import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DragDropContext, Droppable, Draggable } from "@hello-pangea/dnd";
import {
  FaArrowLeft,
  FaGripVertical,
  FaPlay,
  FaPen,
  FaPlus,
  FaTrash,
  FaListUl,
  FaBan,
} from "react-icons/fa";
import { MdPlaylistAdd } from "react-icons/md";
import YoutubeOnlyBadge from "../videos/YoutubeOnlyBadge";
import VideoTitle from "../videos/VideoTitle";
import FavoriteButton from "../videos/FavoriteButton";
import useVideoDurations from "../../hooks/useVideoDurations";
import { useFavorites } from "../../hooks/useExtras";
import { formatDuration } from "../../lib/format";
import { plural } from "../../lib/notify";
import PlaylistCover from "./PlaylistCover";
import { formatUpdated } from "./playlistText";

const thumbOf = (video) => (video.snippet.thumbnails.medium ?? video.snippet.thumbnails.default).url;

// Favorite and Remove are icon-only buttons, as in the queue. A video that is no
// longer in the library has no star (there is nothing left to favorite).
const PlaylistRow = memo(function PlaylistRow({
  videoId,
  video,
  index,
  seconds,
  youtubeOnly,
  inQueue,
  onRemove,
  isFavorite,
  onToggleFavorite,
}) {
  const title = video?.snippet.title ?? "Unavailable video";
  const length = video ? formatDuration(seconds) : null;
  return (
    <Draggable draggableId={videoId} index={index}>
      {(provided, snapshot) => (
        <li
          className={`yq-row queue-row${snapshot.isDragging ? " is-dragging" : ""}${video ? "" : " is-missing"}`}
          ref={provided.innerRef}
          {...provided.draggableProps}
        >
          <span className="drag-handle" title="Drag to reorder" aria-label={`Reorder ${title}`} {...provided.dragHandleProps}>
            <FaGripVertical />
          </span>
          <span className="queue-position">{index + 1}</span>
          {video ? (
            <img src={thumbOf(video)} alt="" className="queue-thumb" loading="lazy" />
          ) : (
            <span className="queue-thumb pl-thumb-missing" aria-hidden="true">
              <FaBan />
            </span>
          )}
          <div className="queue-info">
            <VideoTitle className="yq-title" title={title} />
            <div className="yq-meta text-truncate">
              {video
                ? [video.snippet.channelTitle, length].filter(Boolean).join(" · ")
                : "Removed from your library. It is skipped when the playlist plays."}
            </div>
            {(inQueue || youtubeOnly) && (
              <div className="d-flex flex-wrap gap-1 mt-1">
                {inQueue && <span className="yq-badge-queued">In queue</span>}
                {youtubeOnly && <YoutubeOnlyBadge />}
              </div>
            )}
          </div>
          {length && <span className="pl-duration d-none d-md-inline">{length}</span>}
          <div className="queue-row-actions">
            {video && <FavoriteButton video={video} isFavorite={isFavorite} onToggle={onToggleFavorite} />}
            <button
              type="button"
              className="btn queue-icon-btn queue-remove"
              onClick={() => onRemove(videoId, index)}
              aria-label={`Remove ${title} from the playlist`}
              title="Remove from the playlist (it stays in your library)"
            >
              <FaTrash aria-hidden="true" />
            </button>
          </div>
        </li>
      )}
    </Draggable>
  );
});

/**
 * One playlist: its videos in playback order, with drag-to-reorder and Remove,
 * plus Play, Add to queue, Add videos, Edit and Delete for the whole playlist.
 */
function PlaylistDetail({
  playlist,
  libraryById,
  queuedIds,
  youtubeOnlyIds,
  onBack,
  onPlay,
  onQueue,
  onAddVideos,
  onEdit,
  onDelete,
  onReorder,
  onRemoveVideo,
}) {
  const { videoIds } = playlist;
  const { favoriteSet, toggleFavorite } = useFavorites();
  const available = useMemo(
    () => videoIds.map((id) => libraryById.get(id)).filter(Boolean),
    [videoIds, libraryById]
  );
  const availableIds = useMemo(() => available.map((v) => v.id.videoId), [available]);
  const durations = useVideoDurations(availableIds);
  const totalSeconds = available.reduce((sum, v) => sum + (durations[v.id.videoId] ?? 0), 0);
  const missing = videoIds.length - available.length;

  // Once the big title has scrolled up under the sticky bar, the bar shows the
  // playlist's name. Capture catches the page scrolling and the wide-screen panel.
  const barRef = useRef(null);
  const titleRef = useRef(null);
  const [titleHidden, setTitleHidden] = useState(false);
  useEffect(() => {
    const check = () => {
      if (!barRef.current || !titleRef.current) return;
      const barBottom = barRef.current.getBoundingClientRect().bottom;
      setTitleHidden(titleRef.current.getBoundingClientRect().bottom <= barBottom);
    };
    check();
    document.addEventListener("scroll", check, { capture: true, passive: true });
    window.addEventListener("resize", check);
    return () => {
      document.removeEventListener("scroll", check, { capture: true });
      window.removeEventListener("resize", check);
    };
  }, []);

  const handleDragEnd = useCallback(
    (result) => {
      if (!result.destination || result.destination.index === result.source.index) return;
      const next = [...videoIds];
      next.splice(result.destination.index, 0, next.splice(result.source.index, 1)[0]);
      onReorder(next);
    },
    [videoIds, onReorder]
  );

  const meta = [
    plural(available.length, "video"),
    missing > 0 ? `${missing} unavailable` : null,
    formatDuration(totalSeconds),
    formatUpdated(playlist),
  ].filter(Boolean);

  return (
    <section>
      {/* Sticks under the header, so the way back is always in reach. */}
      <div className="pl-back-bar" ref={barRef}>
        <button type="button" className="btn btn-sm btn-link pl-back px-0" onClick={onBack}>
          <FaArrowLeft aria-hidden="true" /> All playlists
        </button>
        {/* A copy of the title for sight only; screen readers have the heading below. */}
        <span className={`pl-back-title${titleHidden ? " is-shown" : ""}`} aria-hidden="true">
          {playlist.name}
        </span>
      </div>

      <div className="pl-header">
        <PlaylistCover videos={available} className="pl-header-cover" />
        <div className="min-w-0 flex-grow-1">
          <h2 className="pl-header-title" ref={titleRef}>
            {playlist.name}
          </h2>
          {playlist.description && <p className="pl-header-description">{playlist.description}</p>}
          <div className="yq-meta">{meta.join(" · ")}</div>
          <div className="pl-actions">
            <button
              className="btn yq-btn-primary d-flex align-items-center gap-1"
              onClick={() => onPlay(available)}
              disabled={available.length === 0}
              title="Replace the queue with this playlist and start playing it"
            >
              <FaPlay aria-hidden="true" /> Play
            </button>
            <button
              className="btn yq-btn-toggle d-flex align-items-center gap-1"
              onClick={() => onQueue(available)}
              disabled={available.length === 0}
              title="Add this playlist's videos to the end of the queue"
            >
              <MdPlaylistAdd size={20} aria-hidden="true" /> <span>Add to queue</span>
            </button>
            <button className="btn yq-btn-toggle d-flex align-items-center gap-1" onClick={onAddVideos}>
              <FaPlus aria-hidden="true" /> <span>Add videos</span>
            </button>
            <button
              className="btn yq-btn-toggle d-flex align-items-center gap-1"
              onClick={onEdit}
              aria-label="Edit name and description"
              title="Edit name and description"
            >
              <FaPen aria-hidden="true" /> <span>Edit</span>
            </button>
            <button
              className="btn yq-btn-ghost-danger d-flex align-items-center gap-1"
              onClick={onDelete}
              aria-label="Delete playlist"
              title="Delete this playlist (its videos stay in your library)"
            >
              <FaTrash aria-hidden="true" /> <span className="d-none d-sm-inline">Delete</span>
            </button>
          </div>
        </div>
      </div>

      {videoIds.length === 0 ? (
        <div className="yq-empty">
          <FaListUl aria-hidden="true" />
          <div className="yq-empty-title">This playlist is empty</div>
          <div>Use Add videos to pick songs from your library.</div>
        </div>
      ) : (
        <DragDropContext onDragEnd={handleDragEnd}>
          <div className="queue-scroll">
            <Droppable droppableId={`playlist-${playlist.id}`}>
              {(provided) => (
                <ul className="yq-list" ref={provided.innerRef} {...provided.droppableProps}>
                  {videoIds.map((id, index) => (
                    <PlaylistRow
                      key={id}
                      videoId={id}
                      video={libraryById.get(id)}
                      index={index}
                      seconds={durations[id]}
                      youtubeOnly={youtubeOnlyIds?.has(id)}
                      inQueue={queuedIds.has(id)}
                      onRemove={onRemoveVideo}
                      isFavorite={favoriteSet.has(id)}
                      onToggleFavorite={toggleFavorite}
                    />
                  ))}
                  {provided.placeholder}
                </ul>
              )}
            </Droppable>
          </div>
        </DragDropContext>
      )}
    </section>
  );
}

export default memo(PlaylistDetail);
