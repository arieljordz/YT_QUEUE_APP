// Whether this tab is the room's active player right now (usePlayerLease sets
// it). Remote sync reads it: the player must keep following the remote quickly
// even when its tab is in the background with nothing playing.
let activePlayer = false;

export const setActivePlayer = (active) => {
  activePlayer = active;
};

export const isActivePlayer = () => activePlayer;
