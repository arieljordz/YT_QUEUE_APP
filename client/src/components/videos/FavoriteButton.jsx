import { FaStar, FaRegStar } from "react-icons/fa";

/**
 * An icon-only star that adds the video to favorites or takes it out (filled =
 * favorite). Sized like the other row icon buttons (.queue-icon-btn).
 */
export default function FavoriteButton({ video, isFavorite, onToggle, className = "" }) {
  const { title } = video.snippet;
  return (
    <button
      type="button"
      className={`btn queue-icon-btn favorite-star${isFavorite ? " is-favorite" : ""} ${className}`}
      onClick={() => onToggle(video.id.videoId)}
      aria-pressed={isFavorite}
      aria-label={isFavorite ? `Remove ${title} from favorites` : `Add ${title} to favorites`}
      title={isFavorite ? "Remove from favorites" : "Add to favorites"}
    >
      {isFavorite ? (
        <FaStar className="is-on" aria-hidden="true" />
      ) : (
        <FaRegStar className="is-off" aria-hidden="true" />
      )}
    </button>
  );
}
