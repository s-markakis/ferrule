// Regenerates docs/media/*.png for the README: the real UI in headless Chromium,
// talking to made-up devices, so no picture can show a real network.
//
//   node scripts/readme-media.mjs
import { createServer } from "vite";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browser, stubTauri } from "./ui-stub.mjs";

const OUT = "docs/media";
const [W, H] = [1180, 720];

// Runs in the page after the stub: devices that answer, files, snapshots.
function demo() {
  const c = (n, s) => `\x1b[${n}m${s}\x1b[m`;
  const ros = (id, path = "") => `[${c(36, "admin")}@${c(32, id)}] ${path}> `;
  const nl = "\r\n";
  const SCREENS = {
    "core-rtr-01": [
      "core-rtr-01#show ip interface brief",
      "Interface              IP-Address      OK? Method Status                Protocol",
      "GigabitEthernet0/0     203.0.113.2     YES NVRAM  up                    up",
      "GigabitEthernet0/1     10.0.0.1        YES NVRAM  up                    up",
      "GigabitEthernet0/2     unassigned      YES NVRAM  administratively down down",
      "Vlan10                 10.0.10.1       YES NVRAM  up                    up",
      "Vlan20                 10.0.20.1       YES NVRAM  up                    up",
      "Loopback0              10.255.0.1      YES NVRAM  up                    up",
      "core-rtr-01#show ip ospf neighbor",
      "",
      "Neighbor ID     Pri   State           Dead Time   Address         Interface",
      "10.255.0.2        1   FULL/DR         00:00:36    10.0.0.2        GigabitEthernet0/1",
      "10.255.0.3        1   FULL/BDR        00:00:31    10.0.0.3        GigabitEthernet0/1",
      "core-rtr-01#",
    ].join(nl),
    "dist-sw-01": [
      "dist-sw-01#show vlan brief",
      "",
      "VLAN Name                             Status    Ports",
      "---- -------------------------------- --------- -----------------------",
      "1    default                          active    Gi1/0/23, Gi1/0/24",
      "10   STAFF                            active    Gi1/0/1, Gi1/0/2",
      "20   GUEST                            active    Gi1/0/3, Gi1/0/4",
      "99   MGMT                             active    Gi1/0/48",
      "dist-sw-01#",
    ].join(nl),
    "chr-lab": [
      ros("chr-lab") + c(36, "/ip address ") + c(35, "print"),
      "Flags: D - " + c(1, "DYNAMIC"),
      "Columns: " + c(1, "ADDRESS, NETWORK, INTERFACE"),
      c(1, "#   ADDRESS          NETWORK       INTERFACE"),
      "0   192.168.88.1/24  192.168.88.0  bridge",
      "1   10.0.30.1/24     10.0.30.0     vlan30",
      "2 D 198.51.100.7/24  198.51.100.0  ether1",
      ros("chr-lab"),
    ].join(nl),
  };
  const BEFORE = [
    "# 2026-12-22 21:58:04 by RouterOS 7.25.3",
    "/interface vlan",
    "add interface=bridge name=vlan30 vlan-id=30",
    "/ip firewall filter",
    "add action=accept chain=forward connection-state=established,related",
    "add action=accept chain=forward comment=\"guest to anywhere\" in-interface=vlan30",
    "/ip service",
    "set telnet disabled=no",
  ].join("\n");
  const AFTER = BEFORE.replace("21:58:04", "22:07:41")
    .replace("\"guest to anywhere\" in-interface=vlan30", "\"guest to internet only\" in-interface=vlan30 \\\n    out-interface=ether1")
    .replace("telnet disabled=no", "telnet disabled=yes");
  const file = (name, i) => ({ name, path: name, size: 512, mtime: 1797969600 - i });
  const answers = {
    evidence_list: (a) => (a.kind === "configs" ? [file("chr-lab-1797970061.120-after.txt", 0), file("chr-lab-1797969484.310-before.txt", 577)] : []),
    evidence_read: (a) => (a.name.includes("before") ? BEFORE : AFTER),
    sftp_list: () => [
      { name: "skins", is_dir: true, size: 0 },
      { name: "chr-lab-before-upgrade.backup", is_dir: false, size: 56320 },
      { name: "chr-lab.rsc", is_dir: false, size: 18432 },
      { name: "hotspot-login.html", is_dir: false, size: 6144 },
    ],
  };
  const inner = window.__TAURI_INTERNALS__.invoke;
  const text = new TextEncoder();
  const send = (id, s) => window.__emit(id, btoa(String.fromCharCode(...text.encode(s))));
  const ids = {};
  window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
    if (answers[cmd]) return answers[cmd](args);
    const r = await inner(cmd, args);
    if (cmd === "ssh_connect") {
      const host = args.host ?? args.spec?.host ?? args.req?.host;
      ids[host] = args.id;
      setTimeout(() => send(args.id, SCREENS[host] ?? ""), 150);
    }
    return r;
  };
  window.demo = {
    wait: (ms) => new Promise((r) => setTimeout(r, ms)),
    $: (id) => document.getElementById(id),
    send: (host, s) => send(ids[host], s),
    ros,
    tab: (host) => [...document.querySelectorAll("#tabs *")].find((e) => !e.children.length && e.textContent === host),
    run(title) {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyK", key: "k", metaKey: true, bubbles: true }));
      const inp = document.getElementById("palInput");
      inp.value = title;
      inp.dispatchEvent(new Event("input"));
      if (title) inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    },
  };
}

// Each scene starts from a freshly loaded page and runs in it.
const SCENES = {
  hero: async () => {},
  broadcast: async ({ $, tab, wait }) => {
    tab("dist-sw-01").click();
    $("cast").click();
    await wait(100);
    const dots = [...document.querySelectorAll("#tabs button")].filter((b) => /broadcast/i.test(b.title + b.ariaLabel));
    dots[0]?.click();
    await wait(100);
    $("castInput").value = "show clock";
  },
  "new-session": async ({ $ }) => $("newBtn").click(),
  diff: async ({ run, tab, wait }) => {
    tab("chr-lab").click();
    run("config snapshots");
    await wait(200);
    for (const n of ["before", "after"]) {
      [...document.querySelectorAll("#cfgModal *")].find((e) => !e.children.length && e.textContent.includes(n + ".txt")).click();
      await wait(200);
    }
  },
  sftp: async ({ run, tab }) => {
    tab("chr-lab").click();
    run("open sftp");
  },
  palette: async ({ run }) => run(""),
  dark: async ({ tab }) => tab("chr-lab").click(),
};

// The brand banner: logo, line and the hero shot. `banner` tops the README,
// `social` is 16:9 for posts and link previews. Both come out 3840px wide.
const BANNERS = { banner: [1600, 520], social: [1600, 900] };
function bannerPage(tall, shot) {
  const uri = (file, type) => `data:${type};base64,${readFileSync(file).toString("base64")}`;
  const pills = ["SSH", "Serial", "Telnet", "Cisco IOS", "MikroTik RouterOS"].map((t) => `<span>${t}</span>`).join("");
  return `<!doctype html><style>
    * { box-sizing: border-box; margin: 0; }
    body { height: 100vh; overflow: hidden; background: #1c1a19; color: #fff; font-family: -apple-system, "Helvetica Neue", Arial, sans-serif; }
    .text { position: absolute; left: 80px; top: 50%; transform: translateY(-50%); width: 610px; }
    .mark { display: flex; align-items: center; gap: 24px; }
    .mark img { width: ${tall ? 132 : 104}px; }
    h1 { font-size: ${tall ? 100 : 82}px; letter-spacing: -0.035em; line-height: 1; }
    p { margin-top: ${tall ? 44 : 28}px; font-size: ${tall ? 44 : 35}px; font-weight: 600; line-height: 1.2; letter-spacing: -0.015em; }
    .pills { margin-top: ${tall ? 44 : 28}px; display: flex; flex-wrap: wrap; gap: 10px; }
    .pills span { border: 1.5px solid #e4542f; border-radius: 8px; padding: 7px 14px; font-size: 20px; font-weight: 500; }
    .shot { position: absolute; left: 760px; top: ${tall ? 130 : 64}px; width: 1060px; border-radius: 14px; box-shadow: 0 24px 70px rgba(0,0,0,.6); }
  </style>
  <img class="shot" src="data:image/png;base64,${shot}">
  <div class="text"><div class="mark"><img src="${uri("src-tauri/icons/logo.svg", "image/svg+xml")}"><h1>ferrule</h1></div>
  <p>The terminal that knows what device it is talking to.</p><div class="pills">${pills}</div></div>`;
}

const server = await createServer({
  logLevel: "error",
  server: { port: 0, host: "127.0.0.1" },
  plugins: [
    {
      name: "readme-media",
      transformIndexHtml: () => [{ tag: "script", children: `(${stubTauri})();(${demo})()`, injectTo: "head-prepend" }],
    },
  ],
});
await server.listen();
const url = `http://127.0.0.1:${server.httpServer.address().port}/`;
const profile = mkdtempSync(join(tmpdir(), "ferrule-media-"));
// Without WebGL xterm falls back to DOM text, which a 2x screenshot renders sharply.
const page = spawn(browser, ["--headless=new", "--disable-3d-apis", "--force-device-scale-factor=2", "--no-first-run", "--hide-scrollbars", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deadline = setTimeout(() => (console.error("readme-media: timed out"), page.kill(), process.exit(1)), 60000);

try {
  let port;
  while (!port) {
    await sleep(100);
    try {
      port = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0];
    } catch {
      /* not up yet */
    }
  }
  const target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok) => (ws.onopen = ok));
  const waiting = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    waiting.get(m.id)?.(m);
  };
  let n = 0;
  const cdp = async (method, params = {}) => {
    const id = ++n;
    ws.send(JSON.stringify({ id, method, params }));
    const m = await new Promise((ok) => waiting.set(id, ok));
    const err = m.error?.message ?? m.result.exceptionDetails?.exception?.description;
    if (err) throw new Error(`${method}: ${err}`);
    return m.result;
  };
  await cdp("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 2, mobile: false });
  mkdirSync(OUT, { recursive: true });
  let sharpHero; // the hero again at 3x, so the 4K banners never upscale it
  for (const [name, scene] of Object.entries(SCENES)) {
    const theme = name === "dark" ? "dark" : "light";
    await cdp("Page.navigate", { url });
    await sleep(300);
    await cdp("Runtime.evaluate", { expression: `localStorage.setItem("ferrule-theme", "${theme}"); location.reload()` });
    await sleep(1300);
    await cdp("Runtime.evaluate", { expression: `(${scene})(window.demo)`, awaitPromise: true });
    await sleep(500);
    const { data } = await cdp("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(OUT, `${name}.png`), Buffer.from(data, "base64"));
    console.log(`${OUT}/${name}.png`);
    if (name === "hero") {
      await cdp("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 3, mobile: false });
      await sleep(400);
      sharpHero = (await cdp("Page.captureScreenshot", { format: "png" })).data;
      await cdp("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 2, mobile: false });
    }
  }
  await cdp("Page.navigate", { url: "about:blank" });
  const { frameTree } = await cdp("Page.getFrameTree");
  for (const [name, [width, height]] of Object.entries(BANNERS)) {
    await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 3840 / width, mobile: false });
    await cdp("Page.setDocumentContent", { frameId: frameTree.frame.id, html: bannerPage(height > 600, sharpHero) });
    await sleep(400);
    const { data } = await cdp("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(OUT, `${name}.png`), Buffer.from(data, "base64"));
    console.log(`${OUT}/${name}.png`);
  }
} finally {
  clearTimeout(deadline);
  page.kill();
  await server.close();
  await sleep(300);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
process.exit(0);
