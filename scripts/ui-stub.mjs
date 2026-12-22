// Shared by layout-check and readme-media: a browser to run the real UI in, and
// a stand-in for the Tauri backend.
import { existsSync } from "node:fs";

const BROWSERS = [
  process.env.CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
];
export const browser = BROWSERS.find((b) => b && existsSync(b));
if (!browser) {
  console.error("no Chromium-family browser found; set $CHROME");
  process.exit(2);
}

// Runs in the page before the app: enough of the Tauri bridge for the UI to boot.
export function stubTauri() {
  const saved = [
    { name: "core-rtr-01", folder: "Hotel/Core", kind: "ssh", host: "10.0.0.1", user: "admin", env: "prod", autolog: true },
    { name: "dist-sw-01", folder: "Hotel/Core", kind: "ssh", host: "10.0.0.2", user: "admin", env: "prod" },
    { name: "chr-lab", folder: "Lab", kind: "ssh", host: "192.168.88.1", user: "admin", env: "lab" },
    { name: "console", folder: "Lab", kind: "serial", path: "/dev/cu.usbserial-110", baud: 9600 },
    { name: "old-pdu", kind: "tcp", host: "10.0.9.4", port: 23, telnet: true },
  ];
  const tab = (host, env) => ({ spec: { kind: "ssh", host, user: "admin", legacy: false }, title: host, env });
  const answers = {
    sessions_load: saved,
    blob_load: (a) =>
      a.key === "workspace"
        ? JSON.stringify({ tabs: [tab("core-rtr-01", "prod"), tab("dist-sw-01", "prod"), tab("chr-lab", "lab")], activeIndex: 0, split: false, secondaryIndex: null })
        : a.key === "backup_seen"
          ? JSON.stringify({ "core-rtr-01": "a", "chr-lab": "a" })
          : "",
    vault_status: { exists: true, unlocked: false, count: 0 },
    list_serial_ports: ["/dev/cu.usbserial-110"],
    agent_state: { enabled: false, send: false },
    backup_fleet: {
      command: null,
      locked: false,
      scheduler: false,
      devices: [
        ["core-rtr-01", "10.0.0.1", "Hotel", "0 3 * * *", [["1", "a"], ["2", "b"]]],
        ["chr-lab", "192.168.88.1", "Lab", "*/20 1-5 * * 1,3,5", [["1", "a"], ["2", ""]]],
        ["a-device-with-a-really-long-name-01", "2001:db8:ffff:ffff:ffff:ffff:ffff:1", "", "", []],
      ].map(([name, host, site, schedule, runs]) => ({
        name, host, site, schedule, kind: "mikrotik",
        attempts: runs.map(([id, sha]) => ({ id, at: `2026-12-2${id}T03:00:00Z`, ok: !!sha, sha, stored: !!sha, error: sha ? "" : "Connection timed out (after 2 attempts)" })),
      })),
    },
  };
  let n = 0;
  const cbs = {};
  const handlers = {};
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
    transformCallback: (cb) => ((cbs[++n] = cb), n),
    invoke: async (cmd, args) => {
      if (cmd === "plugin:event|listen") return (handlers[args.event] = args.handler), ++n;
      if (cmd === "ssh_connect") opened.add(args.id);
      const a = answers[cmd];
      if (a !== undefined) return typeof a === "function" ? a(args) : a;
      return /list|sessions|load/.test(cmd) ? [] : null;
    },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  // Send output to every session the app has opened.
  const opened = new Set();
  window.__close = () => {
    for (const id of opened) cbs[handlers["pty://exit"]]({ event: "pty://exit", id: 0, payload: { id, code: 0 } });
  };
  window.__emit = (id, b64) => cbs[handlers["pty://data"]]({ event: "pty://data", id: 0, payload: { id, b64 } });
  window.__fill = (b64) => {
    for (const id of opened) window.__emit(id, b64);
  };
}
