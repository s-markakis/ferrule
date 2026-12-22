// Layout check: load the real UI (Tauri calls stubbed) in headless Chromium at
// several window sizes and fail on any control that is clipped, covered or off
// screen, on a terminal that no longer fits its pane, and on stray fonts.
//
//   node scripts/layout-check.mjs
//
// Needs a Chromium-family browser ($CHROME to override). Sizes run in iframes,
// because a headless window itself can't go below ~500px.
import { createServer } from "vite";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SIZES = [[480, 320], [640, 480], [820, 600], [1000, 680], [1440, 900], [2560, 1400]];
const BROWSERS = [
  process.env.CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
];
const browser = BROWSERS.find((b) => b && existsSync(b));
if (!browser) {
  console.error("layout-check: no Chromium-family browser found; set $CHROME");
  process.exit(2);
}

// Runs before the app: enough of the Tauri bridge for the UI to boot.
function stubTauri() {
  const saved = [
    { name: "core-rtr-01", folder: "Hotel/Core", kind: "ssh", host: "10.0.0.1", user: "admin", env: "prod", autolog: true },
    { name: "dist-sw-01", folder: "Hotel/Core", kind: "ssh", host: "10.0.0.2", user: "admin", env: "prod" },
    { name: "chr-lab", folder: "Lab", kind: "ssh", host: "192.168.88.1", user: "admin", env: "lab" },
    { name: "console", folder: "Lab", kind: "serial", path: "/dev/cu.usbserial-110", baud: 9600 },
    { name: "old-pdu", kind: "tcp", host: "10.0.9.4", port: 23, telnet: true },
  ];
  const tab = (host, env) => ({ spec: { kind: "ssh", host, user: "admin", legacy: false }, title: host, env });
  const answers = {
    sessions_load: saved,
    blob_load: (a) =>
      a.key === "workspace"
        ? JSON.stringify({ tabs: [tab("core-rtr-01", "prod"), tab("dist-sw-01", "prod"), tab("chr-lab", "lab")], activeIndex: 0, split: false, secondaryIndex: null })
        : "",
    vault_status: { exists: true, unlocked: false, count: 0 },
    list_serial_ports: ["/dev/cu.usbserial-110"],
    agent_state: { enabled: false, send: false },
  };
  let n = 0;
  const cbs = {};
  const handlers = {};
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
    transformCallback: (cb) => ((cbs[++n] = cb), n),
    invoke: async (cmd, args) => {
      if (cmd === "plugin:event|listen") return (handlers[args.event] = args.handler), ++n;
      if (cmd === "ssh_connect") opened.add(args.id);
      const a = answers[cmd];
      if (a !== undefined) return typeof a === "function" ? a(args) : a;
      return /list|sessions|load/.test(cmd) ? [] : null;
    },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  // Send output to every session the app has opened.
  const opened = new Set();
  window.__close = () => {
    for (const id of opened) cbs[handlers["pty://exit"]]({ event: "pty://exit", id: 0, payload: { id, code: 0 } });
  };
  window.__fill = (b64) => {
    for (const id of opened) cbs[handlers["pty://data"]]({ event: "pty://data", id: 0, payload: { id, b64 } });
  };
}

// Runs in the outer page, once per iframe.
async function harness(sizes) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const problems = [];
  // Frames share one keyboard focus, so focus checks take turns.
  let turn = Promise.resolve();
  const alone = (fn) => (turn = turn.then(fn));
  const one = async ([w, h]) => {
    const f = document.createElement("iframe");
    f.style.cssText = `width:${w}px;height:${h}px;border:0;display:block`;
    f.src = "/";
    document.body.appendChild(f);
    await new Promise((r) => (f.onload = r));
    await wait(700);
    const win = f.contentWindow;
    const doc = f.contentDocument;
    const say = (state, msg) => problems.push(`${w}x${h} [${state}] ${msg}`);
    const nameOf = (e) => (e.id ? "#" + e.id : `${e.tagName.toLowerCase()}.${e.className}`) + ` "${(e.textContent || e.placeholder || "").trim().replace(/\s+/g, " ").slice(0, 20)}"`;

    // A control is reachable if it's inside the window and really on top at its
    // centre. Scrollable areas may hide their overflow — that is their job.
    const check = (state, root) => {
      for (const e of root.querySelectorAll("button, input, select, textarea")) {
        const cs = win.getComputedStyle(e);
        if (!e.offsetParent && cs.position !== "fixed") continue;
        if (cs.visibility === "hidden" || cs.opacity === "0" || e.closest(".xterm")) continue;
        if (e.closest("#tabs, #tree, .menu, .sftp-list, .snip-list, .ev-list, .form")) continue;
        const r = e.getBoundingClientRect();
        if (r.left < -0.5 || r.top < -0.5 || r.right > w + 0.5 || r.bottom > h + 0.5) {
          say(state, `off screen: ${nameOf(e)} (${Math.round(r.left)}..${Math.round(r.right)} x ${Math.round(r.top)}..${Math.round(r.bottom)})`);
          continue;
        }
        const top = doc.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
        if (!e.disabled && top !== e && !e.contains(top) && !top?.contains(e)) say(state, `covered: ${nameOf(e)} by ${top && nameOf(top)}`);
        if (e.tagName === "BUTTON" && e.scrollWidth > e.clientWidth + 1) say(state, `text cut: ${nameOf(e)}`);
        if (/INPUT|SELECT/.test(e.tagName) && e.type !== "checkbox" && r.width < 40) say(state, `too narrow to use: ${nameOf(e)}`);
      }
      if (doc.documentElement.scrollWidth > w) say(state, "page scrolls sideways");
    };
    const fits = (state) => {
      const terms = doc.getElementById("terms").getBoundingClientRect();
      for (const x of doc.querySelectorAll(".term")) {
        if (x.style.display === "none") continue;
        const s = x.querySelector(".xterm-screen")?.getBoundingClientRect();
        if (s && (s.bottom > terms.bottom + 1 || s.right > terms.right + 1)) {
          say(state, `terminal overflows its pane by ${Math.round(s.bottom - terms.bottom)}px down, ${Math.round(s.right - terms.right)}px right`);
        }
      }
    };

    check("main", doc.getElementById("app"));
    fits("main");

    // Fonts: one UI face everywhere; mono only where the CSS says so.
    const ui = win.getComputedStyle(doc.body).fontFamily;
    if (/mono|menlo/i.test(ui)) say("fonts", `UI font is monospace: ${ui}`);
    const odd = [...doc.querySelectorAll("button, input, select, label")]
      .filter((e) => !e.closest(".xterm") && !e.classList.contains("mono"))
      .filter((e) => win.getComputedStyle(e).fontFamily !== ui);
    if (odd.length) say("fonts", `${odd.length} controls not in the UI font, e.g. ${nameOf(odd[0])}`);

    // Bars that appear above the terminal must push it, not cut it.
    win.dispatchEvent(new win.KeyboardEvent("keydown"));
    const key = (code) => doc.dispatchEvent(new win.KeyboardEvent("keydown", { code, metaKey: true, bubbles: true }));
    key("KeyF");
    doc.getElementById("cast")?.click();
    await wait(200);
    check("search+broadcast", doc.getElementById("app"));
    fits("search+broadcast");
    doc.getElementById("cast")?.click();
    doc.getElementById("searchClose").click();

    // Toolbar and tab-strip buttons act on the terminal; pressing one must not
    // take the keyboard away from it.
    for (const id of ["log", "rec", "splitBtn", "tabNew"]) {
      const b = doc.getElementById(id);
      if (b.offsetParent && b.dispatchEvent(new win.MouseEvent("mousedown", { bubbles: true, cancelable: true }))) {
        say("focus", `pressing ${nameOf(b)} takes the keyboard from the terminal`);
      }
    }

    // Fill the scrollback, so the resizes below can lose the bottom line.
    const lines = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\r\n");
    win.__fill(btoa(lines));
    await wait(200);
    // Ask the terminal, which draws from its buffer: the DOM scroll position can
    // lag behind after a resize with the prompt in plain view.
    const atEnd = (state) => {
      for (const t of win.__terms) {
        const { viewportY, baseY } = t.buffer.active;
        if (t.element.clientHeight && viewportY !== baseY) say(state, `the prompt is ${baseY - viewportY} lines out of view`);
      }
    };
    atEnd("after output");
    // ...but the wheel must still be able to leave the end.
    const view = [...doc.querySelectorAll(".xterm-viewport")].find((v) => v.clientHeight);
    const before = view.scrollTop;
    view.dispatchEvent(new win.WheelEvent("wheel", { deltaY: -300, bubbles: true, cancelable: true }));
    await wait(400);
    if (view.scrollTop > before - 200) say("wheel", "scrolling up does not stay up");
    view.dispatchEvent(new win.WheelEvent("wheel", { deltaY: 9999, bubbles: true, cancelable: true }));
    await wait(400);
    atEnd("after wheel down");

    // Resize while running, as minimise / maximise do.
    f.style.width = `${Math.max(480, w - 160)}px`;
    f.style.height = `${Math.max(320, h - 120)}px`;
    await wait(200);
    fits("after shrink");
    atEnd("after shrink");
    // Growing is animated, as macOS does it: many small steps, not one jump.
    const small = f.getBoundingClientRect();
    for (let i = 1; i <= 15; i++) {
      f.style.width = `${small.width + ((w - small.width) * i) / 15}px`;
      f.style.height = `${small.height + ((h - small.height) * i) / 15}px`;
      // WebKit reports the clamped scroll position before the new size; Chromium
      // the other way round. Force WebKit's order (reading scrollTop lays out).
      for (const v of doc.querySelectorAll(".xterm-viewport")) {
        if (v.clientHeight && v.scrollTop >= 0) v.dispatchEvent(new win.Event("scroll"));
      }
      await new Promise((r) => requestAnimationFrame(r));
    }
    await wait(300);
    fits("after grow");
    atEnd("after grow");

    // An open menu must own the keyboard: keys leaking to the terminal behind it
    // would be typed into a live device.
    await alone(async () => {
      for (const id of ["sessionMenu", "toolsMenu", "settingsMenu"]) {
        doc.getElementById(id).click();
        await wait(80);
        const menu = doc.querySelector(".menu");
        if (!menu) say(id, "menu did not open");
        else if (doc.activeElement !== menu) say(id, `keyboard is on ${nameOf(doc.activeElement)}, not the menu`);
        const r = menu?.getBoundingClientRect();
        if (r && (r.left < 0 || r.top < 0 || r.right > w || r.bottom > h)) say(id, "menu leaves the window");
        menu?.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        if (doc.querySelector(".menu")) say(id, "Escape did not close the menu");
      }
    });

    // A dialog owns the keyboard. Left on the terminal, whatever is typed goes to
    // the live device behind it, and Escape never reaches the dialog.
    await alone(async () => {
      const term = [...doc.querySelectorAll(".xterm-helper-textarea")].find((t) => t.getClientRects().length);
      for (const m of doc.querySelectorAll(".modal[id]")) {
        term.focus();
        m.classList.remove("hidden");
        await wait(20);
        check(m.id, m);
        if (!m.contains(doc.activeElement)) say(m.id, "opened, but typing still goes to the terminal");
        term.focus(); // e.g. a tab reconnecting behind it
        await wait(0);
        if (!m.contains(doc.activeElement)) say(m.id, "the terminal took the keyboard back from it");
        if (m.id !== "palModal") {
          const tabs = win.__terms.length;
          for (const code of ["KeyK", "KeyT"]) {
            doc.activeElement.dispatchEvent(new win.KeyboardEvent("keydown", { code, metaKey: true, bubbles: true, cancelable: true }));
          }
          await wait(20);
          const pal = doc.getElementById("palModal");
          if (!pal.classList.contains("hidden") || win.__terms.length !== tabs) say(m.id, "shortcuts still act behind it");
          pal.classList.add("hidden");
        }
        // The palette is always opened with its input focused, and listens there.
        if (m.id === "palModal") m.querySelector("input").focus();
        doc.activeElement.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        if (!m.classList.contains("hidden")) say(m.id, "Escape does not close it");
        m.classList.add("hidden");
        await wait(20);
        if (doc.activeElement !== term) say(m.id, "closed without giving the keyboard back to the terminal");
      }
    });

    const banner = doc.getElementById("banner");
    win.__fill(btoa("\r\n[admin@lab] > "));
    await wait(100);
    if (!/Live device/.test(banner.textContent)) say("banner", "a RouterOS prompt is not announced as a live device");
    win.__close();
    await wait(100);
    if (banner.textContent) say("banner", "a closed session is still called a live device");
    f.remove();
  };
  await Promise.all(sizes.map((s) => one(s).catch((e) => problems.push(`${s.join("x")} crashed: ${e.stack}`))));
  await fetch("/__result", { method: "POST", body: JSON.stringify(problems) });
}

let report;
const reported = new Promise((ok) => (report = ok));
const server = await createServer({
  logLevel: "error",
  server: { port: 0, strictPort: false, host: "127.0.0.1" },
  plugins: [
    {
      name: "layout-check",
      transform(code, id) {
        if (!id.endsWith("/src/session.ts")) return;
        const open = "this.term.open(this.el);";
        if (!code.includes(open)) throw new Error("layout-check: cannot find where the terminal opens");
        return code.replace(open, `${open} (window.__terms ??= []).push(this.term);`);
      },
      transformIndexHtml: () => [{ tag: "script", children: `(${stubTauri})()`, injectTo: "head-prepend" }],
      configureServer(s) {
        s.middlewares.use("/__result", (req, res) => {
          let body = "";
          req.on("data", (d) => (body += d));
          req.on("end", () => (res.end(), report(JSON.parse(body))));
        });
        s.middlewares.use("/__layout", (_req, res) => {
          res.setHeader("content-type", "text/html");
          res.end(`<!doctype html><body style="margin:0"><script>(${harness})(${JSON.stringify(SIZES)})</script>`);
        });
      },
    },
  ],
});
await server.listen();
const base = `http://127.0.0.1:${server.httpServer.address().port}`;
const profile = mkdtempSync(join(tmpdir(), "ferrule-layout-"));
const timeout = (ms, what) => new Promise((_, no) => setTimeout(() => no(new Error(what)), ms).unref());

let code = 1;
try {
  const page = spawn(
    browser,
    ["--headless=new", "--no-first-run", "--hide-scrollbars", `--user-data-dir=${profile}`, "--window-size=2600,1500", "--remote-debugging-port=0", `${base}/__layout`],
    { stdio: "ignore" }
  );
  const problems = await Promise.race([reported, timeout(45000, "the page never finished its checks")]).finally(() => page.kill());
  for (const p of problems) console.log("FAIL " + p);
  console.log(problems.length ? `LAYOUT FAILED: ${problems.length} problem(s)` : `LAYOUT OK (${SIZES.length} sizes)`);
  code = problems.length ? 1 : 0;

} catch (e) {
  console.error(`layout-check: ${e.message}`);
} finally {
  await server.close();
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
process.exit(code);
