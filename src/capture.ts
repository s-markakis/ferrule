import type { Device } from "./detect";
import { currentLine } from "./detect";

// Device-specific knowledge for capturing a config and for judging whether a
// command a device just ran was rejected. Pure, so it can be tested.

// How to print the whole running config without paging.
export function captureCommands(device: Device): { pre?: string; cmd: string } | { error: string } {
  switch (device) {
    case "cisco":
      return { pre: "terminal length 0", cmd: "show running-config" };
    case "cisco-config":
      return { error: "leave config mode first (end) — a capture runs show commands" };
    case "mikrotik":
      return { cmd: "/export" };
    case "junos":
      return { cmd: "show configuration | display set | no-more" };
    case "junos-config":
      return { cmd: "run show configuration | display set | no-more" };
    default:
      return { error: "device not recognised — snapshot the scrollback manually instead" };
  }
}

// Turn what came back between sending `cmd` and the next prompt into the config
// text: drop the echoed command (and anything before it) and the trailing prompt.
export function cleanCapture(raw: string, cmd: string): string {
  // Cut the prompt the capture ended on first: it may have been drawn twice.
  const end = raw.lastIndexOf("\n") + 1;
  const lines = (raw.slice(0, end) + currentLine(raw)).replace(/\r+\n/g, "\n").split("\n").map((l) => l.replace(/^\r+/, ""));
  const echo = lines.findIndex((l) => l.includes(cmd));
  const body = lines.slice(echo >= 0 ? echo + 1 : 0);
  body.pop(); // the prompt the capture ended on
  while (body.length && !body[body.length - 1].trim()) body.pop();
  while (body.length && !body[0].trim()) body.shift();
  return body.join("\n");
}

// Lines that change on every capture without the config changing — timestamps,
// byte counts, drifting clock values. Left in the saved snapshot (it is
// evidence) but ignored when diffing, or every diff would show them.
const VOLATILE = [
  /^Building configuration/i,
  /^Current configuration\s*:/i,
  /^! Last configuration change/i,
  /^! NVRAM config last updated/i,
  /^! No configuration change since/i,
  /^ntp clock-period\b/i,
  /^# \S+ \S+ by RouterOS/i, // "# 2026-11-14 22:13:20 by RouterOS 7.16"
  /^# (?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\/\d+\/\d+ .* by RouterOS/i,
];

export const isVolatile = (line: string) => VOLATILE.some((re) => re.test(line.trim()));

export function stripVolatile(text: string): string {
  return text
    .split("\n")
    .filter((l) => !isVolatile(l))
    .join("\n");
}

// RouterOS wraps /export to the terminal's width: "\", newline, four spaces, and
// "\_" for a space that would start the next line. Two captures in differently
// sized windows would differ everywhere, so undo it; then put each line of a
// script on its own line again.
export function forDiff(text: string): string {
  if (/^# .* by RouterOS/im.test(text)) {
    text = text.replace(/\\\r?\n {4}(\\_)?/g, (_, space) => (space ? " " : "")).replace(/\\r\\n/g, "$&\n");
  }
  return stripVolatile(text);
}

// The device rejected the command it was just given. Used to halt a rolling
// broadcast before the same bad line reaches the next device.
const ERRORS: Partial<Record<Device, RegExp[]>> = {
  cisco: [/^\s*% ?(Invalid|Incomplete|Ambiguous|Unknown|Unrecognized|Bad)\b.*/im, /^\s*% .*(not|fail|error|denied).*/im],
  mikrotik: [
    /^.*bad command name.*$/im,
    /^.*syntax error.*$/im,
    /^.*expected (end of command|command name).*$/im,
    /^.*(failure|invalid value|no such item|input does not match).*$/im,
  ],
  junos: [/^\s*(syntax error|unknown command|error:|missing argument|invalid ).*$/im],
  linux: [/^.*(command not found|No such file or directory|Permission denied).*$/im],
};
ERRORS["cisco-config"] = ERRORS.cisco;
ERRORS["junos-config"] = ERRORS.junos;

export function findError(device: Device, output: string): string | null {
  for (const re of ERRORS[device] ?? []) {
    const m = re.exec(output);
    if (m) return m[0].trim();
  }
  return null;
}

// A pager is waiting for a key ("--More--"); a capture answers with a space.
export function atPager(lastLine: string): boolean {
  return /-+\s*more\s*-+|<--- More --->|\(more\)\s*$/i.test(lastLine.trim());
}
