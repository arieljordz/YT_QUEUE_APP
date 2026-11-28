import { LOCAL_CHANGE_EVENT } from "../hooks/useLocalStorage";
import { resetLibrary } from "./libraryStore";

// Everything this browser keeps in localStorage that belongs to one sync room
// (one shared library, queue and set of flags). Settings like the theme are not
// included. The library and its sync state are in IndexedDB (libraryStore).
const ROOM_DATA = {
  videoQueue: [],
  isPaused: false,
  featureFlags: {},
  favoriteIds: [],
  recentlyPlayed: [],
  playlists: [],
};

/**
 * Empties this device's copy of a room's data, so it cannot leak into another
 * room. Components that show the data are told through the same-tab event.
 */
export function clearRoomData() {
  resetLibrary();
  for (const [key, empty] of Object.entries(ROOM_DATA)) {
    localStorage.setItem(key, JSON.stringify(empty));
    window.dispatchEvent(new CustomEvent(LOCAL_CHANGE_EVENT, { detail: key }));
  }
}
