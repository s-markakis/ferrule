// A live session's connection parameters. The tag decides which backend
// command opens it; the frontend never stores secrets here.
export type Spec =
  | { kind: "local" }
  | { kind: "ssh"; host: string; user?: string; port?: number; legacy: boolean; jump?: string }
  | { kind: "serial"; path: string; baud: number };

// Visual environment tag for a saved session — a colour cue so you can see at a
// glance whether the tab in front of you is prod or a lab box.
export type Env = "prod" | "lab" | "staging" | "";

// Mirrors the Rust SavedSession (sessions.rs) — the TOML tree rows.
export interface SavedSession {
  name: string;
  folder?: string;
  kind: "local" | "ssh" | "serial";
  host?: string;
  user?: string;
  port?: number;
  legacy?: boolean;
  jump?: string; // ssh ProxyJump target (user@host[:port]) — passed as -J
  path?: string;
  baud?: number;
  autolog?: boolean; // start logging automatically when opened from the tree
  env?: Env; // prod / lab / staging colour cue
}

// Canonical vault key for an SSH target — the same string whether we're storing
// a password or looking one up at connect time. Non-SSH specs have no key.
export function sshKey(spec: Spec): string | null {
  if (spec.kind !== "ssh") return null;
  return `${spec.user ?? ""}@${spec.host}:${spec.port ?? 22}`;
}

export function specTitle(spec: Spec): string {
  switch (spec.kind) {
    case "local":
      return "local";
    case "ssh":
      return `${spec.user ? spec.user + "@" : ""}${spec.host}${spec.port ? ":" + spec.port : ""}`;
    case "serial":
      return `${spec.path.replace(/^\/dev\//, "")}@${spec.baud}`;
  }
}

export function specToSaved(spec: Spec, name: string, folder?: string): SavedSession {
  const s: SavedSession = { name, folder, kind: spec.kind };
  if (spec.kind === "ssh") {
    s.host = spec.host;
    s.user = spec.user;
    s.port = spec.port;
    s.legacy = spec.legacy;
    s.jump = spec.jump;
  } else if (spec.kind === "serial") {
    s.path = spec.path;
    s.baud = spec.baud;
  }
  return s;
}

// Parse a connect-bar target "user@host:port"; user and port are optional.
export function parseTarget(raw: string): { host: string; user?: string; port?: number } {
  let s = raw.trim();
  let user: string | undefined;
  const at = s.lastIndexOf("@");
  if (at >= 0) {
    user = s.slice(0, at);
    s = s.slice(at + 1);
  }
  let port: number | undefined;
  const colon = s.lastIndexOf(":");
  if (colon >= 0) {
    const p = Number(s.slice(colon + 1));
    if (Number.isInteger(p) && p > 0 && p < 65536) {
      port = p;
      s = s.slice(0, colon);
    }
  }
  return { host: s, user, port };
}

// A terminal sends CR for Enter; convert newlines before sending pasted or
// scripted text so each line executes on the device.
export function toCr(text: string): string {
  return text.replace(/\r?\n/g, "\r");
}

export function savedToSpec(s: SavedSession): Spec {
  if (s.kind === "ssh") {
    return { kind: "ssh", host: s.host ?? "", user: s.user, port: s.port, legacy: !!s.legacy, jump: s.jump };
  }
  if (s.kind === "serial") {
    return { kind: "serial", path: s.path ?? "", baud: s.baud ?? 9600 };
  }
  return { kind: "local" };
}
