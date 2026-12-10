// Iconos propios, SVG en línea (trazo de 1.5 sobre rejilla de 16).
import type { ReactNode } from "react";

function Svg({ children, size = 16 }: { children: ReactNode; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

type P = { size?: number };

export const IconPlus = (p: P) => (
  <Svg {...p}>
    <path d="M8 3v10M3 8h10" />
  </Svg>
);
export const IconClose = (p: P) => (
  <Svg {...p}>
    <path d="M4 4l8 8M12 4l-8 8" />
  </Svg>
);
export const IconSearch = (p: P) => (
  <Svg {...p}>
    <circle cx="7" cy="7" r="4.25" />
    <path d="M10.25 10.25L13.5 13.5" />
  </Svg>
);
export const IconChevron = (p: P) => (
  <Svg {...p}>
    <path d="M6 4l4 4-4 4" />
  </Svg>
);
export const IconFolder = (p: P) => (
  <Svg {...p}>
    <path d="M1.75 4.25c0-.55.45-1 1-1h3.1l1.4 1.5h6c.55 0 1 .45 1 1v6c0 .55-.45 1-1 1H2.75c-.55 0-1-.45-1-1z" />
  </Svg>
);
export const IconFolderPlus = (p: P) => (
  <Svg {...p}>
    <path d="M1.75 4.25c0-.55.45-1 1-1h3.1l1.4 1.5h6c.55 0 1 .45 1 1v6c0 .55-.45 1-1 1H2.75c-.55 0-1-.45-1-1z" />
    <path d="M8 7.25v3.5M6.25 9h3.5" />
  </Svg>
);
export const IconHost = (p: P) => (
  <Svg {...p}>
    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.75" />
    <path d="M4.5 6.25L6.75 8 4.5 9.75M8.5 10h3" />
  </Svg>
);
export const IconGrid = (p: P) => (
  <Svg {...p}>
    <rect x="2.25" y="2.25" width="4.5" height="4.5" rx="1" />
    <rect x="9.25" y="2.25" width="4.5" height="4.5" rx="1" />
    <rect x="2.25" y="9.25" width="4.5" height="4.5" rx="1" />
    <rect x="9.25" y="9.25" width="4.5" height="4.5" rx="1" />
  </Svg>
);
export const IconMore = (p: P) => (
  <Svg {...p}>
    <path d="M3.5 8h.01M8 8h.01M12.5 8h.01" strokeWidth="2" />
  </Svg>
);
export const IconEdit = (p: P) => (
  <Svg {...p}>
    <path d="M10.5 2.75l2.75 2.75-7.5 7.5H3v-2.75z" />
  </Svg>
);
export const IconTrash = (p: P) => (
  <Svg {...p}>
    <path d="M2.75 4.25h10.5M6.25 4V2.75h3.5V4M4.25 4.25l.6 9h6.3l.6-9" />
  </Svg>
);
export const IconUp = (p: P) => (
  <Svg {...p}>
    <path d="M8 12.5v-9M4.25 7L8 3.25 11.75 7" />
  </Svg>
);
export const IconDown = (p: P) => (
  <Svg {...p}>
    <path d="M8 3.5v9M4.25 9L8 12.75 11.75 9" />
  </Svg>
);
export const IconPlug = (p: P) => (
  <Svg {...p}>
    <path d="M5.75 1.75v3M10.25 1.75v3M3.75 4.75h8.5v2.5a4.25 4.25 0 01-8.5 0zM8 11.5v2.75" />
  </Svg>
);
export const IconKey = (p: P) => (
  <Svg {...p}>
    <circle cx="5" cy="11" r="2.75" />
    <path d="M7 9l6.25-6.25M10.5 5.5l2 2M12.25 3.75l1.25 1.25" />
  </Svg>
);
export const IconShield = (p: P) => (
  <Svg {...p}>
    <path d="M8 1.75l5.25 2v4c0 3.1-2.2 5.4-5.25 6.5-3.05-1.1-5.25-3.4-5.25-6.5v-4z" />
    <path d="M8 5.25v3.25M8 10.75h.01" />
  </Svg>
);
export const IconRefresh = (p: P) => (
  <Svg {...p}>
    <path d="M13.25 8a5.25 5.25 0 11-1.6-3.77M13.25 2.5v2.75H10.5" />
  </Svg>
);
export const IconSplitRight = (p: P) => (
  <Svg {...p}>
    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.75" />
    <path d="M8 2.75v10.5" />
  </Svg>
);
export const IconSplitDown = (p: P) => (
  <Svg {...p}>
    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.75" />
    <path d="M1.75 8h12.5" />
  </Svg>
);
export const IconUser = (p: P) => (
  <Svg {...p}>
    <circle cx="8" cy="5.5" r="2.75" />
    <path d="M2.75 13.5c.6-2.4 2.7-3.75 5.25-3.75s4.65 1.35 5.25 3.75" />
  </Svg>
);
export const IconUsers = (p: P) => (
  <Svg {...p}>
    <circle cx="6" cy="5.75" r="2.25" />
    <path d="M1.75 13c.45-2 2.1-3.25 4.25-3.25S9.8 11 10.25 13" />
    <path d="M10.25 3.75a2.25 2.25 0 010 4.1M12 9.9c1.2.45 2 1.5 2.25 3.1" />
  </Svg>
);
export const IconCheck = (p: P) => (
  <Svg {...p}>
    <path d="M3.25 8.5l3 3 6.5-7" />
  </Svg>
);
export const IconCopy = (p: P) => (
  <Svg {...p}>
    <rect x="5.25" y="5.25" width="8" height="8" rx="1.5" />
    <path d="M10.75 5V3.75c0-.55-.45-1-1-1h-6c-.55 0-1 .45-1 1v6c0 .55.45 1 1 1H5" />
  </Svg>
);
export const IconSelector = (p: P) => (
  <Svg {...p}>
    <path d="M5 6.25L8 3.5l3 2.75M5 9.75l3 2.75 3-2.75" />
  </Svg>
);
export const IconGlobe = (p: P) => (
  <Svg {...p}>
    <circle cx="8" cy="8" r="5.5" />
    <path d="M2.5 8h11M8 2.5c1.6 1.5 2.4 3.3 2.4 5.5S9.6 12 8 13.5C6.4 12 5.6 10.2 5.6 8S6.4 4 8 2.5z" />
  </Svg>
);
export const IconSettings = (p: P) => (
  <Svg {...p}>
    <path d="M2.5 4.5h4M10 4.5h3.5M2.5 11.5h3.5M9.5 11.5h4" />
    <circle cx="8.25" cy="4.5" r="1.75" />
    <circle cx="7.75" cy="11.5" r="1.75" />
  </Svg>
);
export const IconLock = (p: P) => (
  <Svg {...p}>
    <rect x="3.25" y="7.25" width="9.5" height="6.5" rx="1.5" />
    <path d="M5.25 7.25v-2a2.75 2.75 0 015.5 0v2" />
  </Svg>
);
export const IconSftp = (p: P) => (
  <Svg {...p}>
    <path d="M1.75 4.25c0-.55.45-1 1-1h3.1l1.4 1.5h6c.55 0 1 .45 1 1v6c0 .55-.45 1-1 1H2.75c-.55 0-1-.45-1-1z" />
    <path d="M6.25 9.75v-3M5 7.75l1.25-1.25L7.5 7.75M9.75 7.25v3M8.5 9l1.25 1.25L11 9" />
  </Svg>
);
export const IconFile = (p: P) => (
  <Svg {...p}>
    <path d="M4 1.75h5l3.25 3.25v8.25c0 .55-.45 1-1 1H4c-.55 0-1-.45-1-1V2.75c0-.55.45-1 1-1z" />
    <path d="M8.75 1.75v3.5h3.5" />
  </Svg>
);
export const IconFileText = (p: P) => (
  <Svg {...p}>
    <path d="M4 1.75h5l3.25 3.25v8.25c0 .55-.45 1-1 1H4c-.55 0-1-.45-1-1V2.75c0-.55.45-1 1-1z" />
    <path d="M8.75 1.75v3.5h3.5M5.5 8.5h5M5.5 11h3.5" />
  </Svg>
);
export const IconLink = (p: P) => (
  <Svg {...p}>
    <path d="M6.75 9.25a2.75 2.75 0 003.9 0l2.1-2.1a2.75 2.75 0 00-3.9-3.9l-.6.6" />
    <path d="M9.25 6.75a2.75 2.75 0 00-3.9 0l-2.1 2.1a2.75 2.75 0 003.9 3.9l.6-.6" />
  </Svg>
);
export const IconHome = (p: P) => (
  <Svg {...p}>
    <path d="M2.25 7.5L8 2.5l5.75 5M3.75 6.5v6.75h3v-3.5h2.5v3.5h3V6.5" />
  </Svg>
);
export const IconEye = (p: P) => (
  <Svg {...p}>
    <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" />
    <circle cx="8" cy="8" r="2" />
  </Svg>
);
export const IconUpload = (p: P) => (
  <Svg {...p}>
    <path d="M8 10.5v-8M4.75 5.5L8 2.25l3.25 3.25M2.75 10.5v2c0 .55.45 1 1 1h8.5c.55 0 1-.45 1-1v-2" />
  </Svg>
);
export const IconDownload = (p: P) => (
  <Svg {...p}>
    <path d="M8 2.25v8M4.75 7.25L8 10.5l3.25-3.25M2.75 10.5v2c0 .55.45 1 1 1h8.5c.55 0 1-.45 1-1v-2" />
  </Svg>
);
export const IconWrap = (p: P) => (
  <Svg {...p}>
    <path d="M2.5 3.75h11M2.5 7.75h8.75a2.25 2.25 0 010 4.5H8.5M10 10.5l-1.75 1.75L10 14M2.5 11.75h3" />
  </Svg>
);
export const IconSidebar = (p: P) => (
  <Svg {...p}>
    <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.5" />
    <path d="M6.25 2.75v10.5" />
  </Svg>
);
export const IconWindow = (p: P) => (
  <Svg {...p}>
    <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.5" />
    <path d="M2.25 5.75h11.5" />
  </Svg>
);
export const IconTerminal = IconHost;
export const IconKeyboard = (p: P) => (
  <Svg {...p}>
    <rect x="1.5" y="4" width="13" height="8" rx="1.5" />
    <path d="M4 6.5h.01M6.5 6.5h.01M9 6.5h.01M11.5 6.5h.01M4.75 9.5h6.5" />
  </Svg>
);
export const IconShieldUser = (p: P) => (
  <Svg {...p}>
    <path d="M8 1.75l5 1.75v4c0 3.1-2.1 5.4-5 6.75-2.9-1.35-5-3.65-5-6.75v-4z" />
    <circle cx="8" cy="6.75" r="1.5" />
    <path d="M5.75 10.75c.5-1 1.3-1.5 2.25-1.5s1.75.5 2.25 1.5" />
  </Svg>
);
/** Vista dividida de SFTP: dos paneles con flechas de ida y vuelta. */
export const IconPanels = (p: P) => (
  <Svg {...p}>
    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.75" />
    <path d="M8 2.75v10.5M3.75 8h2.5M5.25 6.75L6.5 8 5.25 9.25M12.25 8h-2.5M10.75 6.75L9.5 8l1.25 1.25" strokeWidth="1.2" />
  </Svg>
);
export const IconComputer = (p: P) => (
  <Svg {...p}>
    <rect x="2.75" y="3.25" width="10.5" height="7" rx="1.25" />
    <path d="M1.5 12.75h13" />
  </Svg>
);
export const IconDrive = (p: P) => (
  <Svg {...p}>
    <rect x="1.75" y="8.25" width="12.5" height="4.5" rx="1.25" />
    <path d="M2.5 8.5l1.6-4.4c.15-.5.6-.85 1.1-.85h5.6c.5 0 .95.35 1.1.85l1.6 4.4M11.5 10.5h.01" />
  </Svg>
);
export const IconArrowRight = (p: P) => (
  <Svg {...p}>
    <path d="M2.75 8h10.5M9.5 4.25L13.25 8 9.5 11.75" />
  </Svg>
);
export const IconArrowLeft = (p: P) => (
  <Svg {...p}>
    <path d="M13.25 8H2.75M6.5 4.25L2.75 8l3.75 3.75" />
  </Svg>
);
