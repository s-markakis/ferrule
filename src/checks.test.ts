import { describe, it, expect } from "vitest";
import { compare, takeHealth, type Health } from "./checks";

const h = (o: Partial<Health>): Health => ({ interfaces: [], addresses: [], routes: [], ospf: [], bgp: [], arp: [], ...o });
const bad = (a: Health, b: Health) => compare(a, b).filter((f) => f.bad).map((f) => f.text);

describe("compare", () => {
  it("says nothing when nothing changed", () => {
    const a = h({ interfaces: [{ interface: "e1", state: "up" }] });
    expect(compare(a, a)).toEqual([]);
  });
  it("flags a lost neighbour, a dead link and lost routes", () => {
    const a = h({
      ospf: [{ neighbour: "1.1.1.1", state: "Full" }],
      interfaces: [{ interface: "e1", state: "up" }],
      routes: [{ prefix: "10.1.0.0/16", via: "x" }, { prefix: "10.2.0.0/16", via: "x" }],
    });
    const b = h({ interfaces: [{ interface: "e1", state: "down" }] });
    expect(bad(a, b)).toEqual([
      "Interface e1: up → down",
      "2 routes gone: 10.1.0.0/16, 10.2.0.0/16",
      "OSPF neighbour gone: 1.1.1.1",
    ]);
  });
  it("flags a neighbour that is there but no longer working", () => {
    const n = (state: string) => h({ bgp: [{ neighbour: "1.1.1.1", state }] });
    expect(bad(n("Established"), n("Active"))).toHaveLength(1);
    expect(bad(n("Active"), n("Established"))).toEqual([]);
  });
  it("mentions, without alarm, what is new or merely different", () => {
    const f = compare(h({ routes: [{ prefix: "a", via: "x" }] }), h({ routes: [{ prefix: "a", via: "y" }, { prefix: "b", via: "x" }] }));
    expect(f.map((x) => [x.bad, x.text])).toEqual([
      [false, "Route a: x → y"],
      [false, "New route: b"],
    ]);
  });
  it("never passes a check it could not make", () => {
    expect(bad(h({}), h({ bgp: "timeout" }))).toEqual(["BGP could not be checked: the device didn't answer in time"]);
  });
  it("treats a table that vanished as everything in it lost", () => {
    expect(bad(h({ ospf: [{ neighbour: "1.1.1.1", state: "Full" }] }), h({ ospf: null }))).toEqual(["OSPF neighbour gone: 1.1.1.1"]);
  });
  it("shortens long lists", () => {
    const routes = Array.from({ length: 30 }, (_, i) => ({ prefix: `r${i}`, via: "x" }));
    expect(bad(h({ routes }), h({}))[0]).toBe("30 routes gone: r0, r1, r2, r3, r4, r5, r6, r7 and 22 more");
  });
  it("compares only the count of a table too big to read", () => {
    expect(bad(h({ routes: 900000 }), h({ routes: 899990 }))).toEqual([]);
    expect(bad(h({ routes: 900000 }), h({ routes: 100 }))).toHaveLength(1);
  });
});

describe("takeHealth", () => {
  const dev = (answers: Record<string, string | null>) => ({
    device: "cisco" as const,
    title: "r1",
    cols: 80,
    sent: [] as string[],
    async capture(cmd: string) {
      this.sent.push(cmd);
      return cmd in answers ? answers[cmd] : `${cmd}\r\n% Invalid input detected at '^' marker.\r\nR1#`;
    },
  });
  it("never dumps a full routing table", async () => {
    const d = dev({ "show ip route summary": "show ip route summary\r\nTotal           10          950000      0           1           2\r\nR1#", "terminal length 0": "x\r\nR1#" });
    expect((await takeHealth(d)).routes).toBe(950010);
    expect(d.sent).not.toContain("show ip route");
  });
  it("gives up at once on a device that doesn't answer", async () => {
    const d = dev({ "terminal length 0": null });
    await expect(takeHealth(d)).rejects.toThrow("doesn't answer");
    expect(d.sent).toHaveLength(1);
  });
  it("tells a missing feature from a timeout", async () => {
    const r = await takeHealth(dev({ "terminal length 0": "x\r\nR1#", "show ip arp": null }));
    expect([r.ospf, r.arp]).toEqual([null, "timeout"]);
  });
});
