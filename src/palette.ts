// Command palette (⌘K): fuzzy-filter every action from one keyboard-driven
// overlay, instead of hunting the toolbar. The command list is rebuilt each
// open so tabs and saved sessions are current.

export interface PaletteCommand {
  title: string;
  hint?: string;
  run: () => void;
}

let provider: () => PaletteCommand[] = () => [];
let filtered: PaletteCommand[] = [];
let sel = 0;

const $ = (id: string) => document.getElementById(id)!;

function render() {
  const list = $("palList");
  list.innerHTML = "";
  if (filtered.length === 0) {
    const d = document.createElement("div");
    d.className = "pal-empty";
    d.textContent = "no matches";
    list.appendChild(d);
    return;
  }
  filtered.forEach((c, i) => {
    const row = document.createElement("div");
    row.className = "pal-row" + (i === sel ? " sel" : "");
    row.dataset.i = String(i);
    const t = document.createElement("span");
    t.className = "pal-title";
    t.textContent = c.title;
    row.appendChild(t);
    if (c.hint) {
      const h = document.createElement("span");
      h.className = "pal-hint";
      h.textContent = c.hint;
      row.appendChild(h);
    }
    list.appendChild(row);
  });
  (list.querySelector(".pal-row.sel") as HTMLElement | null)?.scrollIntoView({ block: "nearest" });
}

function filter(q: string) {
  const t = q.toLowerCase();
  filtered = provider().filter((c) => (c.title + " " + (c.hint ?? "")).toLowerCase().includes(t));
  sel = 0;
  render();
}

function close() {
  $("palModal").classList.add("hidden");
}

function run(i: number) {
  const c = filtered[i];
  close();
  c?.run();
}

export function openPalette() {
  $("palModal").classList.remove("hidden");
  const inp = $("palInput") as HTMLInputElement;
  inp.value = "";
  filter("");
  inp.focus();
}

export function initPalette(p: () => PaletteCommand[]) {
  provider = p;
  const inp = $("palInput") as HTMLInputElement;
  inp.addEventListener("input", () => filter(inp.value));
  inp.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      sel = Math.min(sel + 1, filtered.length - 1);
      render();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      sel = Math.max(sel - 1, 0);
      render();
    } else if (e.key === "Enter") {
      e.preventDefault();
      run(sel);
    } else if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  });
  // Click a row (mousedown so the input doesn't lose focus first).
  $("palList").addEventListener("mousedown", (e) => {
    const el = (e.target as HTMLElement).closest("[data-i]") as HTMLElement | null;
    if (el) {
      e.preventDefault();
      run(Number(el.dataset.i));
    }
  });
}
