import { useCallback, useEffect, useRef, useState } from "react";
import { LuVolumeX, LuVolume1, LuVolume2 } from "react-icons/lu";
import useLocalStorage from "../../hooks/useLocalStorage";
import { VOLUME_KEY, MUTED_KEY, DEFAULT_VOLUME, clampVolume } from "../../lib/volume";

// Leaving the control closes it after this pause, so brushing past the edge
// (or crossing the gap between icon and slider) doesn't make it flicker.
const COLLAPSE_DELAY_MS = 300;
// After a keyboard change, the level stays on screen this long.
const LEVEL_VISIBLE_MS = 1000;
// Unmuting a volume of 0 with nothing better remembered.
const FALLBACK_VOLUME = 50;

/**
 * The player's volume, in the style of YouTube's: a speaker icon that opens a
 * slider beside it. It sets the player wherever it runs (this tab, another
 * tab or another device of the room); the level and mute state are kept in
 * localStorage and synced like pause and repeat.
 *
 *  - Mouse: hovering opens the slider, leaving closes it (not while dragging).
 *    Clicking the icon mutes / unmutes.
 *  - Touch: there is no hover, so tapping the icon opens / closes the slider;
 *    tapping elsewhere closes it.
 *  - Keyboard: focusing the icon or the slider opens it.
 * Unmuting brings back the level from before the mute.
 */
export default function VolumeControl() {
  const [volume, setVolume] = useLocalStorage(VOLUME_KEY, DEFAULT_VOLUME);
  const [isMuted, setIsMuted] = useLocalStorage(MUTED_KEY, false);
  const level = clampVolume(volume);
  const silent = isMuted || level === 0;
  const Icon = silent ? LuVolumeX : level < 50 ? LuVolume1 : LuVolume2;

  // Why it is open: any of these keeps it open.
  const [hovered, setHovered] = useState(false); // mouse over it
  const [focused, setFocused] = useState(false); // keyboard focus inside it
  const [tapped, setTapped] = useState(false); // opened by a tap (touch)
  const [dragging, setDragging] = useState(false); // slider being dragged
  const expanded = hovered || focused || tapped || dragging;
  const [levelShown, setLevelShown] = useState(false);

  const rootRef = useRef(null);
  const collapseTimer = useRef(null);
  const levelTimer = useRef(null);
  const pointerTypeRef = useRef(null); // the pointer behind the next click / focus
  // The level to bring back when unmuting after the slider was taken to 0: the
  // one from before that drag (or run of key presses), not the last step on
  // the way down.
  const lastAudibleRef = useRef(level > 0 ? level : FALLBACK_VOLUME);
  const gestureStartRef = useRef(null); // the level when the drag / key presses began
  const keyGestureTimer = useRef(null);
  useEffect(() => {
    // Changes from elsewhere (another device, the mute button) count too.
    if (level > 0 && gestureStartRef.current === null) lastAudibleRef.current = level;
  }, [level]);
  const beginGesture = () => {
    if (gestureStartRef.current === null) gestureStartRef.current = level > 0 ? level : lastAudibleRef.current;
  };

  useEffect(
    () => () => {
      clearTimeout(collapseTimer.current);
      clearTimeout(levelTimer.current);
      clearTimeout(keyGestureTimer.current);
    },
    []
  );

  // A drag ends wherever the pointer is let go, also outside the control.
  useEffect(() => {
    if (!dragging) return;
    const stop = () => {
      setDragging(false);
      gestureStartRef.current = null;
    };
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
    return () => {
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
    };
  }, [dragging]);

  // Opened by a tap: a tap anywhere else closes it.
  useEffect(() => {
    if (!tapped) return;
    const closeOutside = (event) => {
      if (!rootRef.current?.contains(event.target)) setTapped(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [tapped]);

  /** Show the level for a moment (a keyboard change has no drag to show it). */
  const flashLevel = useCallback(() => {
    setLevelShown(true);
    clearTimeout(levelTimer.current);
    levelTimer.current = setTimeout(() => setLevelShown(false), LEVEL_VISIBLE_MS);
  }, []);

  const toggleMute = () => {
    if (silent) {
      if (level === 0) setVolume(lastAudibleRef.current || FALLBACK_VOLUME);
      setIsMuted(false);
    } else {
      setIsMuted(true);
    }
  };

  const onIconClick = () => {
    const touch = pointerTypeRef.current === "touch" || pointerTypeRef.current === "pen";
    pointerTypeRef.current = null;
    if (touch) setTapped((open) => !open);
    else toggleMute(); // mouse, or Enter / Space
  };

  const onSliderChange = (event) => {
    const next = clampVolume(event.target.value);
    lastAudibleRef.current = next > 0 ? next : (gestureStartRef.current ?? lastAudibleRef.current);
    setVolume(next);
    // Moving the slider up is a clear wish to hear it again.
    if (isMuted && next > 0) setIsMuted(false);
    if (!dragging) flashLevel();
  };

  const onPointerEnter = (event) => {
    if (event.pointerType !== "mouse") return;
    clearTimeout(collapseTimer.current);
    setHovered(true);
  };
  const onPointerLeave = (event) => {
    if (event.pointerType !== "mouse") return;
    clearTimeout(collapseTimer.current);
    collapseTimer.current = setTimeout(() => setHovered(false), COLLAPSE_DELAY_MS);
  };

  // Only keyboard focus opens it: a mouse click also focuses the icon, and the
  // control must still close when the mouse leaves.
  const onFocus = (event) => {
    let keyboard;
    try {
      keyboard = event.target.matches(":focus-visible");
    } catch {
      keyboard = !pointerTypeRef.current; // a browser without :focus-visible
    }
    if (keyboard) setFocused(true);
  };
  const onBlur = (event) => {
    if (!rootRef.current?.contains(event.relatedTarget)) setFocused(false);
  };

  const shownLevel = silent ? 0 : level;
  const levelText = silent ? "Muted" : `${level}%`;
  return (
    <div
      ref={rootRef}
      className={`vol${expanded ? " is-expanded" : ""}`}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onPointerDown={(event) => {
        pointerTypeRef.current = event.pointerType;
      }}
      onFocus={onFocus}
      onBlur={onBlur}
      onKeyDown={(event) => {
        pointerTypeRef.current = null;
        if (event.key === "Escape") {
          setTapped(false);
          setFocused(false);
        }
      }}
      title={levelText}
    >
      <button
        type="button"
        className="btn vol-btn"
        onClick={onIconClick}
        aria-label={silent ? "Unmute" : "Mute"}
        aria-pressed={silent}
      >
        <Icon aria-hidden="true" />
      </button>
      <div className="vol-track">
        <input
          type="range"
          className="vol-slider"
          min={0}
          max={100}
          step={1}
          value={shownLevel}
          onChange={onSliderChange}
          onPointerDown={() => {
            beginGesture();
            setDragging(true);
          }}
          onKeyDown={() => {
            // Key presses close together are one change.
            beginGesture();
            clearTimeout(keyGestureTimer.current);
            keyGestureTimer.current = setTimeout(() => {
              gestureStartRef.current = null;
            }, LEVEL_VISIBLE_MS);
          }}
          aria-label="Volume"
          aria-valuetext={levelText}
          style={{ "--fill": `${shownLevel}%` }}
        />
      </div>
      <span className={`vol-level${dragging || levelShown ? " is-visible" : ""}`} aria-hidden="true">
        {levelText}
      </span>
    </div>
  );
}
