// Decoding and lifecycle rules for what the backend sends — kept free of DOM
// and Tauri imports so they can be unit-tested.

// Session output arrives base64-encoded (see transport.rs): the bytes can split
// a UTF-8 sequence, so they can't travel as text.
export function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Why a session ended (mirrors transport.rs `Exit`).
export interface ExitInfo {
  code: number | null; // child exit status; null for serial / unknown
  auth_failed: boolean; // a stored password was typed and login still failed
}

export const MAX_RECONNECT = 5;
// Longer than any connect timeout, so a link that lasted this long was really up.
const STABLE_MS = 120_000;

export interface ReconnectInput {
  kind: "local" | "ssh" | "serial" | "tcp";
  exit: ExitInfo;
  attempts: number; // consecutive failed tries so far
  established: boolean; // a device/shell prompt was seen on this connection
  uptimeMs: number;
}

export type ReconnectDecision =
  | { retry: true; attempt: number; delayMs: number }
  | { retry: false; reason: string | null };

// Decide whether a dropped tab should be re-spawned automatically.
//
// The count of consecutive failures only resets when the connection that just
// ended had genuinely been up. Output alone proves nothing: ssh's own
// "Connection refused" is output, and treating it as life is how a tab ends up
// retrying forever.
export function reconnectDecision(i: ReconnectInput): ReconnectDecision {
  // A local shell's exit is intentional, and so is logging out of a device.
  if (i.kind === "local") return { retry: false, reason: null };
  if (i.kind === "ssh" && i.exit.code === 0) return { retry: false, reason: null };
  // Retrying would replay the same rejected password — that locks accounts.
  if (i.exit.auth_failed) {
    return { retry: false, reason: "stored password was rejected — not retrying (fix it in the vault)" };
  }
  const wasUp = i.established || i.uptimeMs >= STABLE_MS;
  const attempt = (wasUp ? 0 : i.attempts) + 1;
  if (attempt > MAX_RECONNECT) {
    return { retry: false, reason: `auto-reconnect gave up after ${MAX_RECONNECT} tries` };
  }
  return { retry: true, attempt, delayMs: attempt * 3000 };
}
