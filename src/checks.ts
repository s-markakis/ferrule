import type { Device } from "./detect";
import { cleanCapture, findError } from "./capture";
import { command, family, parseRouteCount, parseTable, TABLES, type Row, type Table } from "./tables";

// Did the change break something? The device's state before and after, compared
// by what matters to traffic rather than by config lines.

// The part of a Session used here, so tests can stand in for a device.
export interface Asker {
  readonly device: Device;
  readonly title: string;
  readonly cols: number;
  capture(cmd: string, timeoutMs?: number): Promise<string | null>;
}

// Rows; only a count when the table is too big to read; null when the device
// doesn't have it; "timeout" when it never answered.
export type State = Row[] | number | null | "timeout";
export type Health = Record<Table, State>;

const MAX_ROUTES = 2000;

export async function readTable(dev: Asker, table: Table): Promise<State> {
  if (table === "routes") {
    const cmd = command(dev.device, "routeCount");
    const out = cmd && (await dev.capture(cmd, 20000));
    if (out === null) return "timeout";
    const n = out ? parseRouteCount(dev.device, out) : null;
    if (n !== null && n > MAX_ROUTES) return n;
  }
  const cmd = command(dev.device, table);
  if (!cmd) return null;
  const out = await dev.capture(cmd, 20000);
  if (out === null) return "timeout";
  if (findError(dev.device, out)) return null;
  return parseTable(dev.device, table, cleanCapture(out, cmd), dev.cols);
}

export async function takeHealth(dev: Asker, onProgress: (what: string) => void = () => {}): Promise<Health> {
  // One cheap question first: a dead link should be noticed in seconds.
  const probe = { mikrotik: ':put "ok"', cisco: "terminal length 0", junos: "set cli screen-length 0" }[family(dev.device) ?? "mikrotik"];
  const inConfig = dev.device === "cisco-config" ? "do " : dev.device === "junos-config" ? "run " : "";
  if ((await dev.capture(inConfig + probe, 8000)) === null) throw new Error(`${dev.title} doesn't answer`);
  const h = {} as Health;
  for (const t of Object.keys(TABLES) as Table[]) {
    onProgress(TABLES[t]);
    h[t] = await readTable(dev, t);
  }
  return h;
}

export interface Finding {
  bad: boolean;
  text: string;
}

// How to tell a row's identity and condition, and what to call it.
const RULES: Record<Table, { one: string; many: string; key: (r: Row) => string; val: string; lossIsBad: boolean; works?: RegExp }> = {
  interfaces: { one: "Interface", many: "interfaces", key: (r) => r.interface, val: "state", lossIsBad: true, works: /^up$/ },
  addresses: { one: "Address", many: "addresses", key: (r) => `${r.address} on ${r.interface}`, val: "", lossIsBad: false },
  routes: { one: "Route", many: "routes", key: (r) => r.prefix + (r.table && r.table !== "main" ? ` (${r.table})` : ""), val: "via", lossIsBad: true },
  ospf: { one: "OSPF neighbour", many: "OSPF neighbours", key: (r) => r.neighbour, val: "state", lossIsBad: true, works: /^full$/i },
  bgp: { one: "BGP session", many: "BGP sessions", key: (r) => r.neighbour, val: "state", lossIsBad: true, works: /^Established$/ },
  arp: { one: "ARP entry", many: "ARP entries", key: (r) => r.address, val: "mac", lossIsBad: false },
};
const LABEL: Record<Table, string> = { ...TABLES, bgp: "BGP", ospf: "OSPF", interfaces: "Interfaces" };

const SHOWN = 8;
function group(one: string, many: string, keys: string[]): string {
  if (keys.length === 1) return `${one} gone: ${keys[0]}`;
  const more = keys.length - SHOWN;
  return `${keys.length} ${many} gone: ${keys.slice(0, SHOWN).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

export function compare(before: Health, after: Health): Finding[] {
  const out: Finding[] = [];
  for (const t of Object.keys(TABLES) as Table[]) {
    const r = RULES[t];
    const [a, b] = [before[t], after[t]];
    if (a === "timeout" || b === "timeout") {
      out.push({ bad: true, text: `${LABEL[t]} could not be checked: the device didn't answer in time` });
      continue;
    }
    if (typeof a === "number" || typeof b === "number") {
      const n = (s: Row[] | number | null) => (typeof s === "number" ? s : s?.length ?? 0);
      if (n(a) !== n(b)) out.push({ bad: n(b) < n(a) * 0.9, text: `${LABEL[t]}: ${n(a)} → ${n(b)}` });
      continue;
    }
    // Several rows may share a key (a multipath route): compare them as a set.
    const index = (rows: Row[] | null) => {
      const m = new Map<string, string[]>();
      for (const x of rows ?? []) m.set(r.key(x), [...(m.get(r.key(x)) ?? []), x[r.val] ?? ""].sort());
      return m;
    };
    const [was, is] = [index(a), index(b)];
    const gone = [...was.keys()].filter((k) => !is.has(k));
    for (const [k, v] of was) {
      const w = is.get(k);
      if (!w || w.join() === v.join()) continue;
      const broke = !!r.works && v.every((x) => r.works!.test(x)) && !w.every((x) => r.works!.test(x));
      out.push({ bad: broke, text: `${r.one} ${k}: ${v.join(", ")} → ${w.join(", ")}` });
    }
    if (gone.length) out.push({ bad: r.lossIsBad, text: group(r.one, r.many, gone) });
    const fresh = [...is.keys()].filter((k) => !was.has(k));
    if (fresh.length === 1) out.push({ bad: false, text: `New ${/^[A-Z]{2}/.test(r.one) ? r.one : r.one.toLowerCase()}: ${fresh[0]}` });
    else if (fresh.length) out.push({ bad: false, text: `${fresh.length} new ${r.many}: ${fresh.slice(0, SHOWN).join(", ")}${fresh.length > SHOWN ? " …" : ""}` });
  }
  return out;
}
