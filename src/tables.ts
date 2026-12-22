import type { Device } from "./detect";

// What a device shows as a table, read into rows. Pure: used for the Tables
// panel and to compare a device's state before and after a change (checks.ts).

export type Row = Record<string, string>;
export type Table = "interfaces" | "addresses" | "routes" | "ospf" | "bgp" | "arp";
export type Family = "mikrotik" | "cisco" | "junos";

export const TABLES: Record<Table, string> = {
  interfaces: "Interfaces",
  addresses: "Addresses",
  routes: "Routes",
  ospf: "OSPF neighbours",
  bgp: "BGP sessions",
  arp: "ARP",
};

export function family(d: Device): Family | null {
  if (d === "mikrotik") return "mikrotik";
  if (d === "cisco" || d === "cisco-config") return "cisco";
  if (d === "junos" || d === "junos-config") return "junos";
  return null;
}

const ROS = (path: string) => `${path} print terse without-paging`;
const COMMANDS: Record<Family, Partial<Record<Table | "routeCount", string>>> = {
  mikrotik: {
    interfaces: ROS("/interface"),
    addresses: ROS("/ip address"),
    routes: ROS("/ip route"),
    ospf: ROS("/routing ospf neighbor"),
    bgp: ROS("/routing bgp session"),
    arp: ROS("/ip arp"),
    routeCount: "/ip route print count-only",
  },
  cisco: {
    interfaces: "show ip interface brief", // lists the addresses too
    routes: "show ip route",
    ospf: "show ip ospf neighbor",
    bgp: "show ip bgp summary",
    arp: "show ip arp",
    routeCount: "show ip route summary",
  },
  junos: {
    interfaces: "show interfaces terse | no-more", // lists the addresses too
    routes: "show route terse | no-more",
    ospf: "show ospf neighbor | no-more",
    bgp: "show bgp summary | no-more",
    arp: "show arp no-resolve | no-more",
    routeCount: "show route summary | no-more",
  },
};

// A change is made from config mode, so the command must work there as well.
export function command(d: Device, table: Table | "routeCount"): string | null {
  const f = family(d);
  const cmd = f && COMMANDS[f][table];
  if (!cmd) return null;
  return (d === "cisco-config" ? "do " : d === "junos-config" ? "run " : "") + cmd;
}

// To some terminal types RouterOS sends a row cut at the window's edge, going on
// in the next line; to others it sends it whole, however long. So only a line of
// exactly the window's width can go on, and not if the next one starts a row.
const ROW_START = /^\s*(?:\d+\s+(?:[A-Za-z+*]+\s+)?(?:name|address|instance|dst-address)=|[A-Z][A-Za-z+*]*\s+dst-address=)/;

export function unwrap(text: string, cols: number): string[] {
  const out: string[] = [];
  let cut = false;
  for (const l of text.split("\n")) {
    if (cut && !ROW_START.test(l)) out[out.length - 1] += l;
    else out.push(l);
    cut = l.length === cols;
  }
  return out;
}

// "0 DR name=ether1 comment=to the roof" → flags and fields.
function terse(line: string): { flags: string; f: Row } | null {
  const m = /^\s*(?:\d+\s+)?([A-Za-z+*][A-Za-z+* ]*?)?\s*\b([\w.-]+=.*)$/.exec(line);
  if (!m) return null;
  const f: Row = {};
  for (const part of m[2].split(/\s+(?=[a-z][\w.-]*=)/)) {
    const eq = part.indexOf("=");
    f[part.slice(0, eq)] = part.slice(eq + 1).trim();
  }
  return { flags: m[1] ?? "", f };
}

const ROS_SOURCE: [string, string][] = [["o", "ospf"], ["b", "bgp"], ["c", "connected"], ["r", "rip"], ["v", "vpn"]];

function mikrotik(table: Table, line: string): Row | null {
  const t = terse(line);
  if (!t) return null;
  const { flags, f } = t;
  switch (table) {
    case "interfaces":
      return f.name ? { interface: f.name, state: flags.includes("X") ? "disabled" : flags.includes("R") ? "up" : "down" } : null;
    case "addresses":
      return f.address && !flags.includes("X") ? { address: f.address, interface: f.interface ?? "" } : null;
    case "routes":
      if (!f["dst-address"] || !flags.includes("A")) return null; // only what is in use
      return {
        prefix: f["dst-address"],
        via: f.gateway ?? "",
        source: ROS_SOURCE.find(([c]) => flags.includes(c))?.[1] ?? "static/dhcp",
        table: f["routing-table"] ?? "main",
      };
    case "ospf":
      return f["router-id"] ? { neighbour: f["router-id"], address: f.address ?? "", interface: f.interface ?? "", state: f.state ?? "" } : null;
    case "bgp": {
      const peer = f["remote.address"] ?? f.name;
      return peer ? { neighbour: peer, as: f["remote.as"] ?? "", state: flags.includes("E") ? "Established" : "Down" } : null;
    }
    case "arp":
      return f.address ? { address: f.address, mac: f["mac-address"] ?? "", interface: f.interface ?? "" } : null;
  }
}

const IP = "\\d+\\.\\d+\\.\\d+\\.\\d+";

function cisco(table: Table, lines: string[]): Row[] {
  const rows: Row[] = [];
  let mask = "";
  for (const l of lines) {
    let m: RegExpExecArray | null;
    switch (table) {
      case "interfaces":
        m = /^(\S+)\s+(\S+)\s+(?:YES|NO)\s+\S+\s+(\S.*?)\s+(up|down)\s*$/.exec(l);
        if (m) {
          rows.push({
            interface: m[1],
            address: m[2] === "unassigned" ? "" : m[2],
            state: /admin/.test(m[3]) ? "disabled" : m[3] === "up" && m[4] === "up" ? "up" : "down",
          });
        }
        break;
      case "routes":
        m = new RegExp(`^\\s+${IP}(/\\d+) is subnetted`).exec(l);
        if (m) mask = m[1];
        else if (/variably subnetted/.test(l)) mask = "";
        m = new RegExp(`^([A-Z][\\w*+%]*(?: [A-Z\\d*+%]{1,2})*)\\s+(${IP})(/\\d+)?\\s+(?:\\[.*?via (\\S+?)(?:,|\\s*$)|is .*, (\\S+)$|\\[)`).exec(l.trimEnd());
        if (m) rows.push({ prefix: m[2] + (m[3] ?? mask), via: m[4] ?? m[5] ?? "", source: m[1] });
        break;
      case "ospf":
        m = new RegExp(`^(${IP})\\s+\\d+\\s+(\\w+)/\\s*\\S*\\s+\\S+\\s+(${IP})\\s+(\\S+)`).exec(l);
        if (m) rows.push({ neighbour: m[1], address: m[3], interface: m[4], state: m[2] });
        break;
      case "bgp":
        m = new RegExp(`^\\*?(${IP})\\s+4\\s+(\\S+)(?:\\s+\\d+){5}\\s+\\S+\\s+(\\S.*?)\\s*$`).exec(l);
        if (m) {
          const up = /^\d+$/.test(m[3]);
          rows.push({ neighbour: m[1], as: m[2], state: up ? "Established" : m[3], prefixes: up ? m[3] : "" });
        }
        break;
      case "arp":
        m = new RegExp(`^Internet\\s+(${IP})\\s+\\S+\\s+(\\S+)\\s+\\S+(?:\\s+(\\S+))?`).exec(l);
        if (m) rows.push({ address: m[1], mac: m[2], interface: m[3] ?? "" });
        break;
    }
  }
  return rows;
}

function junos(table: Table, lines: string[]): Row[] {
  const rows: Row[] = [];
  for (const l of lines) {
    let m: RegExpExecArray | null;
    switch (table) {
      case "interfaces":
        m = /^(\S+)\s+(up|down)\s+(up|down)(?:\s+inet\s+(\S+))?/.exec(l);
        if (m) rows.push({ interface: m[1], address: m[4] ?? "", state: m[2] === "down" ? "disabled" : m[3] });
        break;
      case "routes":
        m = new RegExp(`^\\*\\s+(?:[?VIN]\\s+)?(${IP}/\\d+)\\s+(\\w)\\s+\\d+.*?>?(\\S+)\\s*$`).exec(l);
        if (m) rows.push({ prefix: m[1], via: m[3].replace(/^>/, ""), source: m[2] });
        break;
      case "ospf":
        m = new RegExp(`^(${IP})\\s+(\\S+)\\s+(\\w+)\\s+(${IP})\\s`).exec(l);
        if (m) rows.push({ neighbour: m[4], address: m[1], interface: m[2], state: m[3] });
        break;
      case "bgp":
        m = new RegExp(`^(${IP})\\s+(\\d+)(?:\\s+\\d+){4}\\s+(?:\\d+[wd]\\S*\\s+)?\\S+\\s+(\\S+)`).exec(l);
        // Established peers show "Establ" or their prefix counts ("1/2/2/0").
        if (m) rows.push({ neighbour: m[1], as: m[2], state: /^Establ|\//.test(m[3]) ? "Established" : m[3] });
        break;
      case "arp":
        m = new RegExp(`^([0-9a-f:]{17})\\s+(${IP})\\s+(\\S+)`).exec(l);
        if (m) rows.push({ address: m[2], mac: m[1], interface: m[3] });
        break;
    }
  }
  return rows;
}

export function parseTable(d: Device, table: Table, text: string, cols: number): Row[] {
  const plain = text.replace(/\r/g, "");
  switch (family(d)) {
    case "mikrotik":
      return unwrap(plain, cols).map((l) => mikrotik(table, l)).filter((r): r is Row => !!r);
    case "cisco":
      return cisco(table, plain.split("\n"));
    case "junos":
      return junos(table, plain.split("\n"));
    default:
      return [];
  }
}

export function parseRouteCount(d: Device, text: string): number | null {
  const plain = text.replace(/\r/g, "");
  switch (family(d)) {
    case "mikrotik": {
      const m = /^\s*(\d+)\s*$/m.exec(plain);
      return m && Number(m[1]);
    }
    case "cisco": {
      const m = /^Total\s+(\d+)\s+(\d+)/m.exec(plain);
      return m && Number(m[1]) + Number(m[2]);
    }
    case "junos": {
      const all = [...plain.matchAll(/\d+ destinations, (\d+) routes/g)];
      return all.length ? all.reduce((n, m) => n + Number(m[1]), 0) : null;
    }
    default:
      return null;
  }
}

// Rows that are not identical on all `devices`. `device` is the column that says
// where a row came from.
export function onlyDifferences(rows: Row[], devices: number): Row[] {
  const rest = ({ device: _, ...r }: Row) => JSON.stringify(r);
  const on = new Map<string, Set<string>>();
  for (const r of rows) on.set(rest(r), (on.get(rest(r)) ?? new Set()).add(r.device));
  return rows.filter((r) => on.get(rest(r))!.size < devices);
}

// Device output is not trusted: a cell starting like a formula would run in a
// spreadsheet, so it gets a leading apostrophe.
export function toCsv(cols: string[], rows: Row[]): string {
  const cell = (v: string) => {
    if (/^[=+\-@\t]/.test(v)) v = "'" + v;
    return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  };
  return [cols, ...rows.map((r) => cols.map((c) => r[c] ?? ""))].map((l) => l.map(cell).join(",")).join("\n") + "\n";
}
