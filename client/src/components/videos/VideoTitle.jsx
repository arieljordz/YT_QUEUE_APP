import { useEffect, useRef, useState } from "react";

// One ResizeObserver shared by every title on the page (lists can be long).
const onResize = new WeakMap();
let observer = null;
function observe(el, callback) {
  observer ??= new ResizeObserver((entries) => {
    for (const entry of entries) onResize.get(entry.target)?.(entry.target);
  });
  onResize.set(el, callback);
  observer.observe(el);
  return () => {
    observer.unobserve(el);
    onResize.delete(el);
  };
}

/**
 * A video title clamped to a few lines (2 by default, 3 on phones). When the
 * text doesn't fit, tapping or clicking it shows the whole title, and again
 * folds it back. Touch screens have no hover tooltip, so this is how phones
 * read a long title.
 */
export default function VideoTitle({ title, className = "", as = "div" }) {
  const Tag = as;
  const ref = useRef(null);
  const [isClamped, setIsClamped] = useState(false);
  // Expansion belongs to one title: a new video in the same spot starts folded.
  const [expandedTitle, setExpandedTitle] = useState(null);
  const expanded = expandedTitle === title;

  useEffect(() => {
    const el = ref.current;
    if (!el || expanded) return undefined;
    return observe(el, (node) => setIsClamped(node.scrollHeight > node.clientHeight + 1));
  }, [title, expanded]);

  const toggle = (event) => {
    event.stopPropagation();
    setExpandedTitle(expanded ? null : title);
  };

  const canToggle = isClamped || expanded;
  const classes = ["video-title", "text-truncate-2", className, canToggle && "is-clampable", expanded && "is-expanded"]
    .filter(Boolean)
    .join(" ");

  return (
    <Tag
      ref={ref}
      className={classes}
      title={canToggle && !expanded ? title : undefined}
      onClick={canToggle ? toggle : undefined}
      onKeyDown={
        canToggle
          ? (event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                toggle(event);
              }
            }
          : undefined
      }
      role={canToggle ? "button" : undefined}
      tabIndex={canToggle ? 0 : undefined}
      aria-expanded={canToggle ? expanded : undefined}
    >
      {title}
    </Tag>
  );
}
