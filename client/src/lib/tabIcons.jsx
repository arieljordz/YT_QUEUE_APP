import {
  MdLibraryMusic,
  MdQueueMusic,
  MdSearch,
  MdOndemandVideo,
  MdFeaturedPlayList,
  MdOutlineLibraryMusic,
  MdOutlineQueueMusic,
  MdOutlineSearch,
  MdOutlineOndemandVideo,
  MdOutlineFeaturedPlayList,
} from "react-icons/md";

/** The icons of the main tabs (Material Design set). */
export const TAB_ICONS = {
  library: <MdLibraryMusic aria-hidden="true" />,
  playlists: <MdFeaturedPlayList aria-hidden="true" />,
  queue: <MdQueueMusic aria-hidden="true" />,
  search: <MdSearch aria-hidden="true" />,
  player: <MdOndemandVideo aria-hidden="true" />,
};

/** The same icons drawn as outlines: the phone's bottom bar shows these for the
    tabs that aren't open, and the filled one for the open tab. */
export const TAB_OUTLINE_ICONS = {
  library: <MdOutlineLibraryMusic aria-hidden="true" />,
  playlists: <MdOutlineFeaturedPlayList aria-hidden="true" />,
  queue: <MdOutlineQueueMusic aria-hidden="true" />,
  search: <MdOutlineSearch aria-hidden="true" />,
  player: <MdOutlineOndemandVideo aria-hidden="true" />,
};
