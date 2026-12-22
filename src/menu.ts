// Popup menus: the toolbar's Session / Tools / Settings and the sidebar's
// per-session menu. Items are built on open, so checkmarks are always current.

export type MenuItem =
  | "-" // separator
  | { heading: string }
  | { label: string; run: () => void; hint?: string; checked?: boolean; disabled?: boolean; danger?: boolean };

interface Point {
  x: number;
  y: number;
}
interface Size {
  w: number;
  h: number;
}

const GAP = 8; // kept clear between a menu and the window edge

export function place(at: Point, menu: Size, win: Size): Point {
  return {
    x: Math.max(GAP, Math.min(at.x, win.w - menu.w - GAP)),
    y: Math.max(GAP, Math.min(at.y, win.h - menu.h - GAP)),
  };
}

// The next usable entry from `from` in direction `dir`, wrapping; -1 if none.
export function step(items: MenuItem[], from: number, dir: 1 | -1): number {
  const n = items.length;
  let i = from < 0 && dir < 0 ? 0 : from;
  for (let tries = 0; tries < n; tries++) {
    i = (i + dir + n) % n;
    const it = items[i];
    if (it !== "-" && "run" in it && !it.disabled) return i;
  }
  return -1;
}

let dismiss: ((refocus: boolean) => void) | null = null;

export function closeMenu() {
  dismiss?.(false);
}

export function openMenu(items: MenuItem[], at: Point, onClose: (refocus: boolean) => void = () => {}) {
  closeMenu();
  const el = document.createElement("div");
  el.className = "menu";
  el.setAttribute("role", "menu");
  el.tabIndex = -1;
  let sel = -1;
  const rows: (HTMLElement | null)[] = [];

  const select = (i: number) => {
    rows[sel]?.classList.remove("sel");
    sel = i;
    rows[sel]?.classList.add("sel");
    rows[sel]?.scrollIntoView({ block: "nearest" });
  };
  const close = (refocus: boolean) => {
    dismiss = null;
    el.remove();
    document.removeEventListener("mousedown", outside, true);
    window.removeEventListener("resize", closeMenu);
    onClose(refocus);
  };
  const choose = (i: number) => {
    const it = items[i];
    if (!it || it === "-" || !("run" in it) || it.disabled) return;
    close(true);
    it.run();
  };
  const outside = (e: MouseEvent) => {
    if (!el.contains(e.target as Node)) close(false);
  };

  items.forEach((it, i) => {
    const row = document.createElement("div");
    rows.push(null);
    if (it === "-") {
      row.className = "menu-sep";
    } else if ("heading" in it) {
      row.className = "menu-heading";
      row.textContent = it.heading;
    } else {
      rows[i] = row;
      row.className = "menu-item" + (it.disabled ? " disabled" : "") + (it.danger ? " danger" : "");
      row.setAttribute("role", it.checked === undefined ? "menuitem" : "menuitemcheckbox");
      if (it.checked !== undefined) row.setAttribute("aria-checked", String(it.checked));
      if (it.disabled) row.setAttribute("aria-disabled", "true");
      const tick = document.createElement("span");
      tick.className = "menu-tick";
      tick.textContent = it.checked ? "✓" : "";
      const label = document.createElement("span");
      label.className = "menu-label";
      label.textContent = it.label;
      const hint = document.createElement("span");
      hint.className = "menu-hint";
      hint.textContent = it.hint ?? "";
      row.append(tick, label, hint);
      row.addEventListener("mouseenter", () => select(it.disabled ? -1 : i));
      row.addEventListener("click", () => choose(i));
    }
    el.appendChild(row);
  });

  el.addEventListener("keydown", (e) => {
    if (e.key === "Tab") return close(true);
    const act: Record<string, () => void> = {
      ArrowDown: () => select(step(items, sel, 1)),
      ArrowUp: () => select(step(items, sel, -1)),
      Enter: () => choose(sel),
      " ": () => choose(sel),
      Escape: () => close(true),
    };
    if (!act[e.key]) return;
    e.preventDefault();
    e.stopPropagation();
    act[e.key]();
  });

  document.body.appendChild(el);
  const p = place(at, { w: el.offsetWidth, h: el.offsetHeight }, { w: window.innerWidth, h: window.innerHeight });
  el.style.left = `${p.x}px`;
  el.style.top = `${p.y}px`;
  dismiss = close;
  document.addEventListener("mousedown", outside, true);
  window.addEventListener("resize", closeMenu);
  el.focus();
}

// Make `btn` open a menu below itself; pressing it again closes the menu.
export function menuButton(btn: HTMLElement, items: () => MenuItem[], refocus: () => void) {
  btn.setAttribute("aria-haspopup", "menu");
  btn.setAttribute("aria-expanded", "false");
  let wasOpen = false;
  // An open menu closes itself on this mousedown, before our click fires; note
  // the state first (this listener is registered earlier, so it runs earlier).
  document.addEventListener("mousedown", (e) => {
    if (btn.contains(e.target as Node)) wasOpen = btn.getAttribute("aria-expanded") === "true";
  }, true);
  btn.addEventListener("click", () => {
    if (wasOpen) {
      wasOpen = false;
      return;
    }
    const r = btn.getBoundingClientRect();
    btn.setAttribute("aria-expanded", "true");
    openMenu(items(), { x: r.left, y: r.bottom + 4 }, (back) => {
      btn.setAttribute("aria-expanded", "false");
      if (back) refocus();
    });
  });
}
