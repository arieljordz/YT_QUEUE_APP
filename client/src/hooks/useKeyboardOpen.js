import { useEffect, useState } from "react";

const NOT_TYPED = new Set(["button", "checkbox", "radio", "range", "submit", "reset", "file", "color", "image"]);
const isTextField = (el) =>
  Boolean(el) &&
  (el.isContentEditable || el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && !NOT_TYPED.has(el.type)));

/**
 * True while a touch device's on-screen keyboard is open: a text field has focus
 * and the visible area got clearly shorter. (Focus alone isn't enough: Android's
 * back button closes the keyboard but leaves the field focused.)
 */
export default function useKeyboardOpen() {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!window.matchMedia?.("(pointer: coarse)").matches) return undefined;
    const viewport = window.visualViewport;
    const height = () => viewport?.height ?? window.innerHeight;
    // The tallest the visible area has been at this width (keyboard closed).
    let width = window.innerWidth;
    let fullHeight = height();
    let timer = 0;

    const check = () => {
      if (window.innerWidth !== width) {
        // Turned the phone: start measuring again.
        width = window.innerWidth;
        fullHeight = height();
      }
      fullHeight = Math.max(fullHeight, height());
      setOpen(isTextField(document.activeElement) && height() < fullHeight * 0.8);
    };
    // Focus moves before the keyboard finishes opening or closing, so check again after.
    const checkSoon = () => {
      clearTimeout(timer);
      check();
      timer = setTimeout(check, 300);
    };

    // Both: browsers differ in which one fires when the keyboard opens or closes.
    viewport?.addEventListener("resize", check);
    window.addEventListener("resize", check);
    window.addEventListener("focusin", checkSoon);
    window.addEventListener("focusout", checkSoon);
    return () => {
      clearTimeout(timer);
      viewport?.removeEventListener("resize", check);
      window.removeEventListener("resize", check);
      window.removeEventListener("focusin", checkSoon);
      window.removeEventListener("focusout", checkSoon);
    };
  }, []);

  return open;
}
