// When to lock the vault on its own. Pure, so the policy is testable; main.ts
// feeds it a clock and the time of the last key/mouse activity.

export const IDLE_LOCK_MS = 15 * 60_000;
export const TICK_MS = 30_000;

export interface IdleInput {
  now: number;
  lastActivity: number;
  lastTick: number; // when the watcher last ran
}

// Lock after a stretch with no input — or when the watcher itself was not
// running for much longer than its interval, which means the machine slept
// (timers don't fire while suspended) and the lid may have been closed with
// the vault open.
export function lockReason(i: IdleInput): "idle" | "sleep" | null {
  if (i.now - i.lastTick > TICK_MS * 4) return "sleep";
  if (i.now - i.lastActivity >= IDLE_LOCK_MS) return "idle";
  return null;
}
