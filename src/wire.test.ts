import { describe, it, expect } from "vitest";
import { b64ToBytes, reconnectDecision, MAX_RECONNECT } from "./wire";

describe("b64ToBytes", () => {
  it("round-trips arbitrary bytes, including a split UTF-8 sequence", () => {
    expect([...b64ToBytes("")]).toEqual([]);
    expect([...b64ToBytes("Zm9vYg==")]).toEqual([102, 111, 111, 98]);
    expect([...b64ToBytes("//4A")]).toEqual([0xff, 0xfe, 0x00]);
    // first two bytes of "€" (e2 82 ac) — invalid alone, must survive intact
    expect([...b64ToBytes("4oI=")]).toEqual([0xe2, 0x82]);
  });
});

describe("reconnectDecision", () => {
  const base = { kind: "ssh" as const, exit: { code: 255, auth_failed: false }, attempts: 0, established: false, uptimeMs: 500 };

  it("never reconnects a local shell or a clean logout", () => {
    expect(reconnectDecision({ ...base, kind: "local" }).retry).toBe(false);
    expect(reconnectDecision({ ...base, exit: { code: 0, auth_failed: false }, established: true }).retry).toBe(false);
  });

  it("never replays a rejected stored password", () => {
    const d = reconnectDecision({ ...base, exit: { code: 255, auth_failed: true } });
    expect(d.retry).toBe(false);
    expect(d.retry === false && d.reason).toMatch(/rejected/);
  });

  it("gives up on a host that keeps refusing, despite ssh printing errors", () => {
    let attempts = 0;
    let tries = 0;
    for (;;) {
      const d = reconnectDecision({ ...base, attempts });
      if (!d.retry) break;
      attempts = d.attempt;
      tries++;
      expect(tries).toBeLessThanOrEqual(MAX_RECONNECT);
    }
    expect(tries).toBe(MAX_RECONNECT);
  });

  it("backs off linearly", () => {
    const d = reconnectDecision({ ...base, attempts: 2 });
    expect(d).toEqual({ retry: true, attempt: 3, delayMs: 9000 });
  });

  it("starts over after a connection that was really up", () => {
    const seen = reconnectDecision({ ...base, attempts: MAX_RECONNECT, established: true });
    expect(seen).toEqual({ retry: true, attempt: 1, delayMs: 3000 });
    const long = reconnectDecision({ ...base, attempts: MAX_RECONNECT, uptimeMs: 600_000 });
    expect(long.retry).toBe(true);
  });

  it("retries a serial line that dropped", () => {
    const d = reconnectDecision({ ...base, kind: "serial", exit: { code: null, auth_failed: false } });
    expect(d.retry).toBe(true);
  });
});
