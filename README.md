# ferrule

A network engineer's terminal — local shells, SSH, and **serial console** in one
window, with a session tree, broadcast-to-many, and device awareness
(MikroTik/Cisco/UniFi). The front-end to the [`netssh`] broker; the human
counterpart to the AI-drivable path.

> *A ferrule is the metal sleeve crimped onto the end of a console cable.*

## Status

**Steps 1–4: three transports, tabs, and a saved-session tree.** A Tauri 2
window hosting xterm.js. Every session sits behind a `Transport` trait: local
shell and SSH run as a command under a PTY (SSH = the **system `ssh` binary**, so
ferrule inherits everything OpenSSH does — legacy kex/ciphers, `known_hosts`,
keys, ssh-agent, `ProxyJump`, `ssh_config` — for almost no code); serial is a
direct port stream. The backend keeps an id-keyed map of live sessions and tags
output events with the tab id, so the UI runs **many concurrent tabs**, with
**broadcast input** (type once → every selected tab). A sidebar holds a
**persisted session tree** (click to open; + to save the active tab; right-click
for options; grouped by folder) and the **qsafe credential vault**. **New session**
opens one form for every transport; **quick connect** takes `user@host` directly.

## Stack

- **Shell / window:** [Tauri 2](https://tauri.app) (Rust) — native window, no Electron.
- **Rendering:** [xterm.js](https://xtermjs.org) + WebGL addon — the VT emulator VS Code ships.
- **Backend transports:** `portable-pty` runs the local shell *and* the system `ssh` binary; `serialport` (serial) is next. `russh` is deferred — it only earns its keep for the headless/programmatic path (`netssh`), not the human terminal.
- **Frontend:** Vite + TypeScript, no framework (vanilla, like `noctis-wifi-planner`).

The frontend never learns what is behind a session: every transport implements
the same byte-pipe contract — `pty://data` events out, `pty_write` / `pty_resize`
commands in.

## Build & run

Prerequisites: Rust (stable), Node ≥ 20, Xcode command-line tools.

```sh
npm install            # frontend deps + the Tauri CLI (project-local)
npm run tauri dev      # launches the window with hot-reloaded frontend
```

Release bundle:

```sh
npm run tauri build    # macOS: .app + .dmg under target/release/bundle/
```

### Platforms

macOS is the primary target. Linux and Windows build from the same tree:

- **Linux** — full parity (the control socket, netssh bridge, vault and serial
  all work; `.deb` / `.AppImage` / `.rpm`).
- **Windows** — terminal, SSH (system OpenSSH), serial, tabs, broadcast,
  logging, macros and triggers all work. **Not** on Windows: the control socket
  (Claude Code bridge) and the netssh bridge — both are Unix-domain-socket only,
  so they're compiled out and report as unavailable. The qsafe vault needs a
  Unix-like `qsafe` (it feeds the passphrase over `/dev/stdin`), so it degrades
  to unavailable rather than storing secrets unsafely.

Cross-platform installers are built in CI (native per-OS), not cross-compiled:
the **build-installers** workflow (manual, `workflow_dispatch`) produces the
Linux/Windows installers as private workflow artifacts to test before any public
release.

## Keyboard & palette

- **⌘K** — command palette: every action (connect, panels, toggles, vault,
  switch tab, open a saved session) fuzzy-filtered from one place.
- **⌘T** new local tab · **⌘W** close tab · **⌘1–9** switch tab · **⌘B** toggle
  sidebar · **⌘F** scrollback search · **⌘ +/−/0** font zoom.
- **⌘D** split into two panes (active + another tab, side by side); **⌘↵** moves
  focus to the other pane; the active pane carries a top accent bar.
- **⌘↑ / ⌘↓** jump to the previous / next device prompt in the scrollback.
- Tabs: drag to reorder, double-click to rename. Sidebar: drag edge to resize.
- Everything is in the **Session**, **Tools** and **Settings** menus as well as the
  palette. The toolbar repeats the common ones (broadcast, log, record, split,
  find); a narrow window drops those shortcuts first and floats the sidebar over
  the terminal, so nothing becomes unreachable. A bottom status bar shows the
  message, tab count, device and broadcast state.

## Tests

```sh
./run-tests.sh      # tsc + vitest + layout + cargo test, one GREEN/FAIL line
node scripts/layout-check.mjs   # just the layout: clipped controls, fonts, menu focus, six window sizes
npm test            # vitest only
```

Rust (`cargo test`) covers the backend logic that has no window in it: the ssh
argv builder (validation, `--`, multiplexing options), the auto-login prompt
matcher, the agent control dispatch (off / shared / read-only / prod-confirm /
audit), tunnel specs, SFTP quoting and `ls -l` parsing, vault parsing, the
copilot loopback check, base64, and the sessions/snippets TOML round-trips. One
test drives the real `qsafe` binary (vault save/unlock, evidence seal/unseal)
and skips itself where qsafe isn't installed. The frontend (`vitest`) covers the
pure modules: prompt detection, keyword highlighting, the wire decoding and
auto-reconnect policy, and the type/target/newline helpers. DOM/Tauri/xterm-bound
code (manager, session, transports) is exercised by running the app.

**Smoke test** — `scripts/smoke.py` launches the real app against a throwaway
home directory with a stand-in shell and a fake telnet server. Both ask the
terminal a question; an answer can only arrive if bytes went backend → webview
→ xterm.js → backend → transport, so it catches what unit tests can't (a broken
CSP, a renamed IPC payload, a webview that never renders). It also checks the
control socket is off by default and the config dir is owner-only.

```sh
npm run tauri build -- --debug --no-bundle
python3 scripts/smoke.py src-tauri/target/debug/ferrule    # a window flashes up
```

CI runs it headless (`xvfb-run`), plus `cargo fmt --check` and `cargo clippy -D warnings`; a
weekly `audit` workflow runs `npm audit`, `cargo audit`, and a Windows clippy
pass so the Windows `cfg` branches get compiled.

### exFAT note

If this repo lives on an exFAT volume (e.g. PandorasBox), the Rust `target/` is
redirected to local APFS via `.cargo/config.toml` — exFAT can't store the
symlinks inside a macOS `.app` bundle. `node_modules/` stays in-tree and installs
fine, just slower. Edit the `target-dir` path for your checkout.

## Roadmap

1. ✅ Local PTY loop
2. ✅ SSH transport — system `ssh` under a PTY; auth/host-key prompts handled
   interactively by ssh itself; `legacy` toggle for old gear
3. ✅ Serial transport — `serialport` crate; enumerate ports (`cu.*` on macOS,
   `tty.*` filtered out), baud picker, 8N1/no-flow default with parity/data/stop/
   flow overrides plumbed in the backend
4. ✅ Tabs (id-keyed sessions) + persisted session tree — TOML in the app
   config dir, one level of folders, **no secrets stored** (host/user/port only)
5. ✅ Credential vault — **qsafe-backed** (dedicated PQ keypair in the config
   dir); unlock once per app session, secrets held in memory only; auto-login by
   injecting the stored password at ssh's prompt via the PTY
6. ✅ Broadcast input — a `cast` toggle; per-tab membership dots; typing in a
   member tab fans out to the whole group (red inset border while active)
7. ✅ Per-session logging (backend tee → 0700 logs dir, per-tab ● indicator) +
   keyword highlighting (opt-in SGR injection: errors red, warnings yellow,
   up/ok green)
8. ✅ Device awareness — prompt detection (Cisco IOS incl. config mode,
   MikroTik RouterOS, shell → per-tab badge + live-device banner); **paste-guard**
   that holds a multi-line paste for confirmation (showing line count, target
   count when broadcasting, and device), on by default
9. ✅ SFTP panel (list/navigate/download/upload via the system `sftp`, key/agent
   auth; drag-&-drop upload) · ✅ netssh/golem bridge — shared-session console
   pane + local-model copilot (explain/suggest/fix/generate-config); see below

### Beyond the roadmap

- **Jump host / bastion** — a `jump` field (and per-saved-session) maps to ssh's
  `-J` ProxyJump; comma-separate for multiple hops. The common real-network case
  (everything behind a bastion) without hand-editing `ssh_config`.
- **Tunnels (`⌘K → tunnels`)** — local (`-L`), remote (`-R`) and dynamic SOCKS
  (`-D`) port-forwards that ride the active SSH tab's connection, run as tracked
  headless `ssh -N` children (key/agent auth, `ExitOnForwardFailure`). A pivot
  aid for authorized engagements; close from the same panel.
- **Config snapshots + diff** — snapshot a device tab's scrollback (run
  `show run` / `/export` first, or via a macro) to the 0700 `configs/` dir, then
  diff any two snapshots line by line (pick A then B). Reuses device-awareness
  and the evidence store.
- **Prompt jump (⌘↑ / ⌘↓)** — jump the scrollback to the previous / next device
  prompt, using the same prompt detection that drives the device badge.
- **Environment colour cue** — tag a saved session prod / lab / staging; the pane
  gets a coloured top bar and the tab a matching underline, so you can see at a
  glance whether you're typing into production.
- **Workspace restore** — the open tabs and the split layout are persisted on
  change and restored on next launch (local shells respawn, ssh/serial
  reconnect). Close with nothing open → a fresh local shell.
- **Macros (expect/send)** — scripted login/config sequences: one step per line,
  `command  @@ expect-regex`. Each step sends, then gates the next on the
  device echoing its pattern (15s timeout, aborts on a wrong prompt). Scoped to
  a device, persisted, run against the active tab. The deterministic automation
  the copilot doesn't give you.
- **Triggers** — a regex on output lines that *acts*: `alert` surfaces a notice,
  `stopcast` halts an active broadcast the moment one target errors, so a bad
  config push can't fan out to the whole group.
- **Logs & casts browser** — view a log's tail, reveal a file in Finder, or copy
  the `asciinema play` command, without leaving the app (⌘K → "logs & casts").
- **Auto-reconnect** (opt-in, ⌘K) — re-spawns a dropped ssh/serial tab with
  linear backoff (capped at 5 tries, reset once bytes flow). Paired with ssh
  keepalive (`ServerAliveInterval=30`), a silently-dropped link comes back on
  its own; a local shell's exit is always left alone.
- **Reconnect** a dead tab (⟳) — re-spawns the same spec under its id, reusing
  the terminal.
- **Scrollback search** (⌘F), **font zoom** (⌘ +/−/0, persisted), **copy-on-select**
  and **right-click paste**, **window title** = active tab.
- **Vault secrets** held as `Zeroizing` — wiped from memory on lock/drop.
- **asciinema recording** (`⏺ rec`) → replayable `.cast` in a 0700 `casts/` dir —
  engagement evidence (`asciinema play` / `agg` to gif).
- **Command snippets** (`snip`) scoped to the active device, sent via the
  guarded paste path; persisted as TOML.
- **Auto-log** flag per saved session (the ● on a tree row).
- **Dedicated broadcast input bar** — type once, ↵ sends to the whole group,
  without typing into a live terminal.
- **Light/dark theme** matching the NOCTIS site, with a light-tuned ANSI palette.

### Legacy SSH (the step-2 risk, now resolved)

Old network gear negotiates legacy SSH (`diffie-hellman-group1-sha1`, `aes-cbc`,
`ssh-rsa` host keys). Running the system `ssh` binary resolves this: the `legacy`
toggle appends, with `+`, the SHA-1 kex / CBC ciphers / `ssh-rsa` host-key &
pubkey algorithms to OpenSSH's modern defaults. Verified against OpenSSH 10.3p1
(all compiled in). **`ssh-dss` is intentionally excluded** — OpenSSH 10.x removed
it, and one unknown token makes the whole option fatal (`Bad key types`), which
would break every legacy connect. A DSA-only host needs an older `ssh` binary.

## SFTP

The `sftp` button opens a file browser for the active SSH tab: navigate the
remote tree, download a file to a local directory, or upload a local file to the
current remote directory. It shells out to the system `sftp` in batch mode.

**It rides the tab's connection.** Each SSH tab's `ssh` is a ControlMaster with
its own control socket (a private `/tmp/ferrule-<uid>/` directory — Unix socket
paths are too short for the app config dir). SFTP and tunnels opened from that
tab multiplex over it, so nothing authenticates twice: password-only hosts and
jump-host sessions work. If the tab has no live socket (Windows has no
ControlMaster; or the tab is closed) SFTP falls back to its own connection with
`BatchMode=yes` — key/agent auth, failing fast rather than hanging on a prompt.
Unknown host keys are TOFU-added (`accept-new`); a *changed* key is still
refused.

A **tunnel** opened from a tab is added to that tab's connection (`ssh -O
forward`) and removed with `-O cancel`; it ends when the tab does. Without a
live socket it is a standalone headless `ssh -N` (key/agent auth only).

## Serial console

- **Framing and flow control** are set in *New session → Serial*: `8N1` / `7E1` / `8N2`
  style, and none / RTS-CTS / XON-XOFF. They are saved with the session.
- **Break** — ⌘K → *Serial: send Break* (≈300 ms). This is how you interrupt a
  boot to reach Cisco ROMMON for password recovery.
- **File send** — ⌘K → *Send file to device (XMODEM / YMODEM)…*. XMODEM
  (128-byte, CRC or checksum as the device asks), XMODEM-1K and YMODEM. Start
  the receive on the device first (ROMMON: `xmodem -c flash:image.bin`), then
  send; the terminal is handed back when it finishes or is cancelled. Works on
  serial and raw-TCP tabs. Send only — pulling files off a device has better
  routes.

## Telnet and raw TCP

Type `telnet://host[:port]` or `tcp://host:port` in the target field. Telnet
negotiates echo, window size and terminal type and refuses everything else;
`tcp://` is a transparent socket, for terminal servers that expose a console
port. **Both are cleartext** — everything typed, passwords included, is readable
on the wire — so they exist for lab and legacy gear, and the vault never
auto-fills a login on them.

## Change window

⌘K → *Change window: capture BEFORE config* runs the right command for the
device (`terminal length 0` + `show running-config` on IOS, `/export` on
RouterOS), waits for the prompt, and saves a `<host>-<time>-before.txt`
snapshot. Make the change, then *capture AFTER config + diff*: it captures
again and opens the diff against the latest BEFORE for that host. Lines that
change on every capture (timestamps, byte counts, `ntp clock-period`) are kept
in the snapshot but ignored in the diff. It needs a recognised prompt, and
refuses in config mode.

## Rolling broadcast

In the broadcast bar, ↵ sends the line to every selected tab at once; **⇧↵
sends it one device at a time**. Each device has to come back to a prompt
without rejecting the line (`% Invalid input`, `bad command name`, …) before
the next one receives it, so a bad command stops at the first device instead of
landing on all of them. The status bar reports where it stopped and how many
were not sent. A device whose prompt isn't recognised stops the roll.

## Session tree

- Folders nest with `/` (`villa/core`); ▶ on a folder opens everything in it.
- The filter box narrows the tree by name, host or folder.
- ⌘K → *Sessions: import hosts from ~/.ssh/config* adds the concrete `Host`
  aliases under an `ssh_config` folder. They connect to the **alias**, so
  OpenSSH applies its own HostName / User / Port / ProxyJump / IdentityFile.
  `Include`d files are not followed.

## How targets reach OpenSSH

Host, user and jump strings come from the New session dialog, the quick connect field, `sessions.toml` and the
restored workspace — files that can be imported or hand-edited. `sshargs.rs` is
the one place they become argv for ssh, sftp and tunnels: hosts are
allowlisted, nothing may begin with `-` or carry whitespace, and the destination
always follows `--`, so a host such as `-oProxyCommand=…` is rejected instead of
being parsed as an option.

## netssh / golem bridge

ferrule is the human front-end; [`netssh`] is the AI-drivable SSH broker whose
background daemon holds live device sessions, and `golem` is the local agent
that drives them through netssh's MCP server. ferrule's backend speaks the
**same 0600 Unix-socket, line-delimited-JSON protocol** the daemon uses, so a
session is shared: what golem opens and drives, you can watch and drive here,
and vice versa.

**Built (increment 1):** a **netssh console pane** (Tools → *netssh console*) —
lists the daemon's live sessions (`sessions`), and runs a command against the
selected one (`run`), showing cleaned output. It's command-oriented (not a raw
PTY), so it's a console, not an xterm tab. Socket path: `$NETSSH_SOCK`, else
`$XDG_STATE_HOME/netssh/d.sock`, else `~/.local/state/netssh/d.sock`.

**Copilot (`ai` button):** a local-model copilot — explain / suggest-next /
diagnose-fix / generate-config — over the active tab's output (selection, else
recent scrollback) and detected device. It calls the *same* OpenAI-compatible
endpoint golem uses, honouring `GOLEM_BASE_URL` / `GOLEM_MODEL` /
`GOLEM_API_KEY` (ollama at `127.0.0.1:11434/v1`, `qwen2.5-coder:14b` by
default), so the model never leaves the box. A generated config's code block
goes back to the terminal through the paste-guard with one click.

**Next:** answer `awaiting_input` confirmations (`send_raw`) from the console
pane; snapshot / config-diff.

## Give Claude Code access to the sessions

The reverse direction: expose ferrule's own live tabs so **Claude Code** can see
and drive them. ferrule's backend serves a 0600 Unix **control socket**
(`$FERRULE_SOCK`, else `<app config dir>/control.sock`) with the same
line-delimited-JSON framing (`ping`/`sessions`/`read`/`send`). `mcp/ferrule_mcp.py`
is a stdio MCP server (FastMCP, needs the `mcp` package) that relays it as three
tools: `list_sessions`, `read_session` (recent output, ANSI stripped by default),
`send_keys`.

```sh
claude mcp add ferrule -- python3 /Volumes/PandorasBox/code/tools/ferrule/mcp/ferrule_mcp.py
```

ferrule must be running (it creates the socket on launch). **Agent access is off
at every launch** — until you turn it on, the socket answers only `ping`.

- ⌘K → **Agent access** cycles *off → read-only → read + send → off*. The
  setting is deliberately not persisted.
- ⌘K → **Agent: share / unshare active tab**. Only shared tabs (marked ⇄) are
  listed or readable; an unshared tab looks the same as a nonexistent one.
- Sending needs *read + send*, and a send to a tab tagged **prod** pops a
  confirmation showing exactly what would be typed; no answer in 60s declines.
- Every send attempt — sent, refused or declined — is appended to
  `logs/agent-audit.jsonl` in the app config dir.

What the agent reads is device output, i.e. untrusted text that can try to
steer it; the scoping above is what limits the damage. Authorized use only: this
drives live device sessions.

### macOS serial gotcha

Use the `/dev/cu.*` device for outgoing connections, not `/dev/tty.*` (the latter
blocks on carrier-detect).

## Credential vault

ferrule owns a dedicated qsafe hybrid PQ keypair (`vault_key.bin` 0600 + `.pub`)
in its app config dir. The credential store (`vault.qsafe`) is encrypted to that
public key.

- **Unlock** (once per app session) uses the passphrase + secret key to decrypt
  the store into memory. **Adding a credential re-encrypts with the public key
  alone — no passphrase re-prompt.**
- Passwords are keyed by SSH target (`user@host:port`). On connect, a matching
  entry is typed at ssh's password prompt through the PTY — it never touches
  disk, argv, env, or a `pty://data` event, and ssh's prompt has echo off so it
  never appears on screen. The frontend can *set* a password but can never read
  one back.
- **Auto-login is narrow on purpose** (`pty.rs`, `AutoLogin`). It answers only a
  password prompt that is the *end* of the output; it fires once; and it disarms
  for good when ssh reports the login succeeded (a `LocalCommand` marker) or
  after two minutes. So a later `sudo`, a Cisco `enable`, or a file containing
  the word never receives the password. Through a jump host only OpenSSH's own
  `user@<host>'s password:` prompt for the *target* counts — a bare `Password:`
  could be the bastion. Consequences: with a jump host, a target that prompts
  via keyboard-interactive (`Password:`) or is reached by an ssh_config alias is
  not auto-filled — type it; and a session with a stored password overrides any
  `LocalCommand` of your own for that host.
- A stored password that is rejected is never retried, and auto-reconnect will
  not re-spawn that tab — replaying a bad password is how accounts get locked.
- **Auto-lock:** the vault locks after 15 minutes without keyboard or mouse
  input, and when the machine has slept. Sessions already open are unaffected.
- **Enable secrets** are stored per tab, separate from the login password
  (⌘K → *Vault: save an enable secret*), for serial and telnet tabs
  too. They are typed only when you ask (⌘K → *Vault: type ENABLE secret*),
  never automatically — the backend writes it into the session; it is never
  returned to the frontend.
- The vault fails closed: if it decrypts to something that isn't a credential
  map it refuses to unlock rather than load "empty" (and overwrite itself on
  the next save). Saves go to a temp file and are renamed into place.
- Passphrase and plaintext never hit disk: qsafe reads the passphrase from
  `/dev/stdin` and reads/writes plaintext over `-`.
- In-memory secrets are held as `Zeroizing` (the `zeroize` crate) — wiped from
  memory on lock or drop, not left for a core dump to recover.

## Safe defaults & authorized use

ferrule is operator tooling for **authorized** network administration and
penetration testing of devices you own or have written permission to access.

- Credentials live in the qsafe vault, held only in memory while unlocked; the
  session tree (TOML) stores host/user/port but **never** secrets.
- The app config dir is owner-only (0700); logs, casts, snapshots and saved
  blobs are created 0600. They can still hold sensitive output (a `show run`
  has PSKs in it), so: ⌘K → **Evidence: toggle sealing**. When on, a finished
  log / cast / config snapshot is encrypted to the vault's public key (no
  passphrase needed to write) and the plaintext removed; the in-app viewer asks
  for the vault passphrase to read one back, decrypting in memory only. Off by
  default; needs the vault to exist. A log is plaintext *while it is being
  written* — sealing happens when logging stops or the tab closes.
- **Hash manifest:** every finished log, cast and snapshot gets its SHA-256
  appended to a `SHA256SUMS` file beside it (`shasum -a 256 -c SHA256SUMS`),
  taken over what is actually stored — the sealed file when sealing is on.
- **Evidence directory:** ⌘K → *Evidence: set directory (engagement folder)…*
  sends captures to `<dir>/ferrule/{logs,casts,configs}` instead of the app
  config dir. The directory must already exist; if it is missing at launch (an
  unmounted disk) captures go to the default until it is back. Choose somewhere
  that isn't synced or world-readable.
- **Readable logs:** ⌘K → *Toggle logging — plain text + timestamps* writes
  escape-free text with a UTC timestamp per line (`.txt`) instead of raw bytes.
- Agent access (the control socket) is off at every launch — see above.
- The copilot sends terminal context over plain HTTP, so it refuses an endpoint
  that isn't on this machine unless `GOLEM_ALLOW_REMOTE=1` is set.
- Auto-reconnect retries a dropped link at most 5 times, never after a clean
  logout, and the count only resets after a connection that really came up.
- The webview runs under a Content-Security-Policy (`tauri.conf.json`): no
  remote scripts, no inline script.
- The paste-guard holds any multi-line paste for confirmation before it reaches
  a session — the worst case being a config block fanned out to a broadcast
  group of live routers. On by default; single-line pastes always pass through.

## Releasing (macOS)

`scripts/release-macos.sh` builds the signed, notarized `.app` and `.dmg`. It
refuses to run unless the Developer ID identity and notarization credentials are
in the environment (`APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`,
`APPLE_TEAM_ID`), then verifies the result with `codesign`, `spctl` and
`stapler`. An unsigned build is fine for your own machine; anything you hand to
someone else should go through this.

[`netssh`]: https://github.com/SP1R4
