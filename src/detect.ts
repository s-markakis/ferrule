// Best-effort device classification from the shell/CLI prompt. Heuristic by
// nature — a prompt is just text — so it only ever *upgrades* confidence when a
// known pattern matches; unrecognised output never resets a known device.

export type Device = "cisco" | "cisco-config" | "mikrotik" | "linux" | "unknown";

// CSI, OSC (window titles) and two-/three-byte escapes — the last include
// ESC 7 / ESC 8, which RouterOS 7 puts around its prompt.
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/]*[0-~]/g;
// An escape sequence that has started but not finished at the end of a chunk.
const PARTIAL = /\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*\x1b?|[ -/]*)$/;
const PARTIAL_MAX = 4096;

export function stripAnsi(s: string): string {
  return s.replace(ANSI, "");
}

// Strip a stream: a sequence cut in two by a read boundary is held until the
// rest arrives, or its halves would end up as text in captures and logs.
export function ansiStripper(): (chunk: string) => string {
  let held = "";
  return (chunk) => {
    const s = held + chunk;
    const m = PARTIAL.exec(s);
    held = m && m[0].length <= PARTIAL_MAX ? m[0] : "";
    return stripAnsi(held ? s.slice(0, -held.length) : s);
  };
}

// What the bottom line shows: a device may return to column 0 and draw it again
// (RouterOS does so before every prompt and after every resize).
export function currentLine(clean: string): string {
  const line = clean.slice(clean.lastIndexOf("\n") + 1).replace(/\r+$/, "");
  return line.slice(line.lastIndexOf("\r") + 1);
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
  if (/^\[[^@\]]+@[^\]]+\]\s*(?:\/[\w\-/ ]*)?(?:<SAFE>|>)$/.test(s)) return "mikrotik";
  if (/[\w.\-]+@[\w.\-]+:.*[$#]$/.test(s)) return "linux";
  if (/^[A-Za-z][\w.\-]{0,63}[>#]$/.test(s)) return "cisco";
  return null;
}
