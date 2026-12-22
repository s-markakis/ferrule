import { describe, it, expect } from "vitest";
import { apply, arm, keep, undo } from "./protect";
import { FakeIos, FakeJunos, FakeRos } from "./fakedev";

describe("MikroTik Safe Mode", () => {
  it("undoes the change", async () => {
    const d = new FakeRos();
    const a = await arm(d, 5);
    await d.capture("/ip address add address=1.1.1.1/32");
    await undo(d, a);
    expect([d.config, d.gone]).toEqual([[], true]);
  });
  it("keeps the change, and leaves the session usable", async () => {
    const d = new FakeRos();
    const a = await arm(d, 5);
    await d.capture("/x");
    await keep(d, a);
    expect([d.config, d.gone, d.safe]).toEqual([["/x"], false, false]);
  });
  it("can still undo after an earlier undo left something to redo", async () => {
    const d = new FakeRos();
    d.redo = "*F";
    const a = await arm(d, 5);
    await d.capture("/x");
    await undo(d, a);
    expect(d.config).toEqual([]);
  });
  it("won't press Ctrl-X when already in Safe Mode: that would make the changes permanent", async () => {
    const d = new FakeRos();
    d.safe = true;
    await expect(arm(d, 5)).rejects.toThrow("already in Safe Mode");
    expect(d.sent).not.toContain("\x18");
  });
  it("leaves another session's Safe Mode alone", async () => {
    const d = new FakeRos();
    d.takenElsewhere = true;
    await expect(arm(d, 5)).rejects.toThrow("another session");
    expect(d.sent[d.sent.length - 1]).toBe("d");
  });
  it("notices that RouterOS dropped the undo history, though the prompt still says SAFE", async () => {
    const d = new FakeRos();
    const a = await arm(d, 5);
    for (let i = 0; i < 101; i++) await d.capture(`/x ${i}`);
    expect(d.safe).toBe(true);
    await expect(undo(d, a)).rejects.toThrow("no longer undo");
    expect(d.gone).toBe(false); // don't disconnect for nothing
  });
  it("closes the connection when the device no longer answers", async () => {
    const d = new FakeRos();
    const a = await arm(d, 5);
    d.mute = true;
    expect(await undo(d, a)).toEqual({ done: false, text: expect.stringMatching(/when it notices/) });
    expect(d.gone).toBe(true);
  });
  it("won't claim to keep a change after Safe Mode ended some other way", async () => {
    const d = new FakeRos();
    const a = await arm(d, 5);
    d.safe = false;
    await expect(keep(d, a)).rejects.toThrow("not in Safe Mode");
    expect(d.sent.filter((s) => s === "\x18")).toHaveLength(1);
  });
});

describe("Cisco IOS revert timer", () => {
  it("starts it, confirms from exec mode, and reverts", async () => {
    const d = new FakeIos();
    const a = await arm(d, 7);
    expect(d.sent).toContain("configure terminal revert timer 7");
    await keep(d, a);
    expect([d.pending, d.device]).toEqual([false, "cisco"]);
    const b = await arm(d, 5);
    await undo(d, b);
    expect(d.sent).toContain("configure revert now");
  });
  it("refuses, and leaves config mode, if the device didn't confirm the timer", async () => {
    const d = new FakeIos(false);
    await expect(arm(d, 5)).rejects.toThrow("archive");
    expect(d.device).toBe("cisco");
  });
  it("says so when the timer had already run out", async () => {
    const d = new FakeIos();
    const a = await arm(d, 5);
    d.pending = false;
    await expect(keep(d, a)).rejects.toThrow("No Rollback");
  });
});

describe("Junos commit confirmed", () => {
  it("nothing is live until it is applied, then it needs a second commit", async () => {
    const d = new FakeJunos();
    const a = await arm(d, 5);
    expect(a.live).toBe(false);
    await expect(keep(d, a)).rejects.toThrow("not applied");
    await apply(d, a);
    expect(a.live).toBe(true);
    await keep(d, a);
    expect(d.sent.slice(-3)).toEqual(["commit confirmed 5", "commit", "exit"]);
  });
  it("undoes both before and after it is applied", async () => {
    const d = new FakeJunos();
    await undo(d, await arm(d, 5));
    expect(d.sent.slice(-2)).toEqual(["rollback 0", "exit"]);
    const a = await arm(d, 5);
    await apply(d, a);
    await undo(d, a);
    expect(d.sent.slice(-3)).toEqual(["rollback 1", "commit", "exit"]);
  });
  it("a refused commit isn't treated as live", async () => {
    const d = new FakeJunos();
    const a = await arm(d, 5);
    d.fail = "error: configuration check-out failed";
    await expect(apply(d, a)).rejects.toThrow("check-out failed");
    expect(a.live).toBe(false);
  });
});

it("refuses a device it can't protect", async () => {
  const d = new FakeRos();
  d.device = "linux";
  await expect(arm(d, 5)).rejects.toThrow("only on");
  d.device = "mikrotik";
  await expect(arm(d, 0)).rejects.toThrow("minutes");
  await expect(arm(d, 1.5)).rejects.toThrow("minutes");
});
