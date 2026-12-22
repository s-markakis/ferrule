import type { Session } from "./session";
import { asDev } from "./change";
import { readTable } from "./checks";
import { family, onlyDifferences, TABLES, toCsv, type Row, type Table } from "./tables";

// A device's show / print output as a table: sort, filter, compare across tabs.

interface Deps {
  sessions: () => Session[];
  active: () => Session | null;
}

let deps: Deps;
let rows: Row[] = [];
let devices = 0;
let sort = { col: "", up: true };
let asked = 0; // the newest read wins
const $ = (id: string) => document.getElementById(id)!;
const on = (id: string) => ($(id) as HTMLInputElement).checked;
const say = (m: string) => ($("tblStatus").textContent = m);

const shownRows = () => {
  const q = ($("tblFilter") as HTMLInputElement).value.trim().toLowerCase();
  let r = on("tblDiff") && devices > 1 ? onlyDifferences(rows, devices) : rows;
  if (q) r = r.filter((x) => Object.values(x).some((v) => v.toLowerCase().includes(q)));
  if (sort.col) {
    const dir = sort.up ? 1 : -1;
    r = [...r].sort((a, b) => dir * (a[sort.col] ?? "").localeCompare(b[sort.col] ?? "", undefined, { numeric: true }));
  }
  return r;
};
const columns = () => {
  const all = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return devices > 1 ? all : all.filter((c) => c !== "device");
};

function render() {
  const table = $("tblTable");
  const cols = columns();
  const head = document.createElement("tr");
  for (const c of cols) {
    const th = document.createElement("th");
    const b = document.createElement("button");
    b.textContent = c[0].toUpperCase() + c.slice(1) + (sort.col === c ? (sort.up ? " ↑" : " ↓") : "");
    b.title = "Sort";
    b.addEventListener("click", () => {
      sort = { col: c, up: sort.col === c ? !sort.up : true };
      render();
    });
    th.append(b);
    head.append(th);
  }
  const list = shownRows();
  table.replaceChildren(
    ...(cols.length ? [head] : []),
    ...list.map((r) => {
      const tr = document.createElement("tr");
      for (const c of cols) {
        const td = document.createElement("td");
        td.textContent = r[c] ?? "";
        if (c === "state") td.className = /^(up|full|established)$/i.test(r[c]) ? "ok" : /^disabled$/.test(r[c]) ? "off" : "bad";
        tr.append(td);
      }
      return tr;
    })
  );
  ($("tblCopy") as HTMLButtonElement).disabled = !list.length;
}

async function read() {
  const me = ++asked;
  const table = ($("tblWhat") as HTMLSelectElement).value as Table;
  const active = deps.active();
  const from = (on("tblAll") ? deps.sessions() : active ? [active] : []).filter((s) => !s.closed && family(s.device));
  if (!from.length) return say("Open a MikroTik, Cisco IOS or Junos session first.");
  say(`Reading ${TABLES[table].toLowerCase()} from ${from.length === 1 ? from[0].title : `${from.length} devices`}…`);
  const got = await Promise.all(from.map((s) => readTable(asDev(s), table)));
  if (me !== asked) return;
  rows = [];
  const notes: string[] = [];
  got.forEach((g, i) => {
    const device = from[i].title;
    if (g === "timeout") notes.push(`${device} didn't answer`);
    else if (g === null) notes.push(`${device} doesn't have this table`);
    else if (typeof g === "number") notes.push(`${device} has ${g} routes, too many to list`);
    else rows.push(...g.map((r) => ({ device, ...r })));
  });
  devices = from.length;
  sort = { col: "", up: true };
  render();
  say([`${rows.length} row${rows.length === 1 ? "" : "s"}`, ...notes].join(" · "));
}

export function openTables() {
  $("tblModal").classList.remove("hidden");
  void read();
}

export function initTables(d: Deps) {
  deps = d;
  const what = $("tblWhat") as HTMLSelectElement;
  for (const [v, l] of Object.entries(TABLES)) what.add(new Option(l, v));
  what.addEventListener("change", () => void read());
  $("tblAll").addEventListener("change", () => void read());
  $("tblRead").addEventListener("click", () => void read());
  $("tblDiff").addEventListener("change", render);
  $("tblFilter").addEventListener("input", render);
  $("tblCopy").addEventListener("click", async () => {
    await navigator.clipboard.writeText(toCsv(columns(), shownRows()));
    say("Copied as CSV.");
  });
  $("tblClose").addEventListener("click", () => {
    asked++;
    $("tblModal").classList.add("hidden");
  });
}
