// Best-effort device classification from the shell/CLI prompt. Heuristic by
// nature — a prompt is just text — so it only ever *upgrades* confidence when a
// known pattern matches; unrecognised output never resets a known device.

export type Device = "cisco" | "cisco-config" | "mikrotik" | "linux" | "unknown";

// Matches CSI / simple escape sequences so detection runs on clean text.
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-_]/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI, "");
}

export function deviceLabel(d: Device): string {
  switch (d) {
    case "cisco":
      return "Cisco IOS";
    case "cisco-config":
      return "Cisco IOS — CONFIG MODE";
    case "mikrotik":
      return "MikroTik RouterOS";
    case "linux":
      return "shell";
    default:
      return "";
  }
}

export function deviceShort(d: Device): string {
  switch (d) {
    case "cisco":
      return "IOS";
    case "cisco-config":
      return "CFG";
    case "mikrotik":
      return "ROS";
    case "linux":
      return "sh";
    default:
      return "";
  }
}

export function isNetworkDevice(d: Device): boolean {
  return d === "cisco" || d === "cisco-config" || d === "mikrotik";
}

// Classify from the current (last) line of output. Order matters: the most
// specific patterns win, and linux (`user@host:…$`) is tested before the bare
// `hostname#` Cisco form so a shell prompt isn't mis-read as a router.
export function detectPrompt(line: string): Device | null {
  const s = line.trimEnd();
  if (!s) return null;
  if (/\((?:config|cfg)[^)]*\)\s*#$/i.test(s)) return "cisco-config";
  if (/^\[[^@\]]+@[^\]]+\]\s*(?:\/[\w\-/ ]*)?>$/.test(s)) return "mikrotik";
  if (/[\w.\-]+@[\w.\-]+:.*[$#]$/.test(s)) return "linux";
  if (/^[A-Za-z][\w.\-]{0,63}[>#]$/.test(s)) return "cisco";
  return null;
}
