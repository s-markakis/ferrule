import { describe, it, expect, vi } from "vitest";
import { changeLines, rollout, type Options } from "./rollout";
import { FakeIos, FakeRos } from "./fakedev";

const opt = (o: Partial<Options> = {}): Options => ({ minutes: 5, batch: 2, settleMs: 0, afterFirst: async () => true, stopped: () => false, ...o });
const run = async (devs: any[], lines: string[], o?: Partial<Options>) => {
  const last: Record<string, string> = {};
  const msg = await rollout(devs, lines, opt(o), (i, state) => (last[devs[i].title] = state));
  return { last, msg };
};
const four = () => ["r1", "r2", "r3", "r4"].map((n) => new FakeRos(n));

describe("staged rollout", () => {
  it("changes every device and keeps it", async () => {
    const d = four();
    const { last } = await run(d, ["/x"]);
    expect(d.every((x) => x.config[0] === "/x" && !x.safe)).toBe(true);
    expect(Object.values(last)).toEqual(["kept", "kept", "kept", "kept"]);
  });
  it("a line the first device rejects is undone there and reaches no other", async () => {
    const d = four();
    const { last } = await run(d, ["/x", "bad"]);
    expect(d.map((x) => x.config.length)).toEqual([0, 0, 0, 0]);
    expect(last).toEqual({ r1: "undone" });
    expect(d[1].sent).toEqual([]);
  });
  it("undoes a change that was accepted but broke a neighbour", async () => {
    const d = four();
    d[2].breaksOspf = "/x";
    const { last, msg } = await run(d, ["/x"]);
    expect(last).toEqual({ r1: "kept", r2: "kept", r3: "undone" });
    expect([d[2].config, d[3].sent]).toEqual([[], []]);
    expect(msg).toMatch(/2 kept.*1 undone.*1 not touched/);
  });
  it("waits for a yes after the first device", async () => {
    const d = four();
    await run(d, ["/x"], { afterFirst: async () => false });
    expect(d.map((x) => x.config.length)).toEqual([1, 0, 0, 0]);
  });
  it("undoes and stops when the device goes quiet", async () => {
    const d = four();
    const cap = d[0].capture.bind(d[0]);
    d[0].capture = async (c) => (c === "/x" ? ((d[0].mute = true), null) : cap(c));
    const { last } = await run(d, ["/x"]);
    expect([last, d[0].gone, d[1].sent]).toEqual([{ r1: "undo pending" }, true, []]);
  });
  it("doesn't keep a change whose undo time has passed: a device with a timer has undone it", async () => {
    const d = four();
    let now = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const cap = d[0].capture.bind(d[0]);
    d[0].capture = async (c) => (d[0].safe && c.includes("/ip arp") && (now = 6 * 60000), cap(c));
    const { last } = await run(d, ["/x"]);
    clock.mockRestore();
    expect([last, d[0].config]).toEqual([{ r1: "undone" }, []]);
  });
  it("shouts when it could not undo", async () => {
    const d = four();
    d[0].breaksOspf = "/x";
    const cap = d[0].capture.bind(d[0]);
    d[0].capture = async (c) => (c.includes("where .id=") ? `${c}\r\n0\r\n[admin@r1] <SAFE> ` : cap(c));
    const { last, msg } = await run(d, ["/x"]);
    expect([last, d[1].sent]).toEqual([{ r1: "NOT undone" }, []]);
    expect(msg).toMatch(/r1.*NOT undone/);
  });
  it("refuses a mix of vendors, and a change too long for Safe Mode, before touching anything", async () => {
    const [a, b] = [new FakeRos(), new FakeIos()];
    await expect(run([a, b], ["/x"])).rejects.toThrow("same kind");
    await expect(run([a], Array(95).fill("/x"))).rejects.toThrow("90");
    await expect(run([a], [])).rejects.toThrow("no commands");
    expect([a.sent, b.sent]).toEqual([[], []]);
  });
});

it("drops blank lines and comments", () => {
  expect(changeLines("# note\n\n/x \r\n! ios\n  /y")).toEqual(["/x", "  /y"]);
});
