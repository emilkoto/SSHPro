import type { mobile as es } from "../es/mobile";
import type { Translation } from "../types";

export const mobile: Translation<typeof es> = {
  // Key bar
  "keybar.aria": "Terminal keys",
  "keybar.page": "Switch key row",
  "keybar.keyboard": "Show or hide the keyboard",
  "keybar.left": "Left arrow",
  "keybar.down": "Down arrow",
  "keybar.up": "Up arrow",
  "keybar.right": "Right arrow",
  "keybar.home": "Home",
  "keybar.end": "End",
  "keybar.pgup": "PgUp",
  "keybar.pgupAria": "Page up",
  "keybar.pgdn": "PgDn",
  "keybar.pgdnAria": "Page down",
  "keybar.del": "Del",
  "keybar.delAria": "Delete",

  // Terminal
  "mobile.pasteFailed": "Could not read the clipboard.",
  "mobile.copied": "Copied.",
  "mobile.sessionsNotice": { one: "{count} SSH session connected", other: "{count} SSH sessions connected" },
  "mobile.selectText": "Select text",
  "mobile.copyAll": "Copy all",

  // Hosts and sessions
  "mobile.search": "Search hosts",
  "mobile.sessions": "Open sessions",
  "mobile.noMatches": "No host matches the search.",
  "mobile.connect": "Connect",
  "mobile.connectVia": "Connect via {label}",
  "mobile.edit": "Edit",
  "mobile.duplicate": "Duplicate",
  "mobile.newCategory": "New category",
  "mobile.add": "Add",
  "mobile.hostActions": "Actions for {name}",
  "mobile.categoryActions": "Actions for the category {name}",
  "mobile.closeSession": "Close the connection to {title}",
  "mobile.close.title": "Close the connection",
  "mobile.close.message": "“{title}” is connected. Closing it ends the session.",
  "mobile.showSessions": "Open sessions: {count}",
  "mobile.readonly": "Read-only",

  // Settings
  "mobile.quickKeys": "Quick Ctrl combinations",
  "mobile.quickKeys.hint":
    "Letters for the second row of the key bar, separated by spaces (C = Ctrl+C).",
  "mobile.lock.setting": "Lock with Face ID or fingerprint",
  "mobile.lock.hint": "Asks to unlock when the app opens and when you come back after a while.",
  "mobile.lock.unavailable": "This device has no Face ID, fingerprint or passcode set up.",
  "mobile.lock.title": "SSHPro is locked",
  "mobile.lock.unlock": "Unlock",
  "mobile.lock.reason": "Unlock SSHPro",
};
