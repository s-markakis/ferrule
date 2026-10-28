# ferrule

A network engineer's terminal — local shells, SSH, and **serial console** in one
window, with a session tree, broadcast-to-many, and device awareness
(MikroTik/Cisco/UniFi). The front-end to the [`netssh`] broker; the human
counterpart to the AI-drivable path.

> *A ferrule is the metal sleeve crimped onto the end of a console cable.*

## Status

**Step 1 of the roadmap: local PTY loop.** A Tauri 2 window hosting xterm.js,
driving a single local shell through a pseudo-terminal. This is the hard plumbing
(PTY ↔ webview ↔ resize) that every later transport reuses.

## Stack

- **Shell / window:** [Tauri 2](https://tauri.app) (Rust) — native window, no Electron.
- **Rendering:** [xterm.js](https://xtermjs.org) + WebGL addon — the VT emulator VS Code ships.
- **Backend transports:** `portable-pty` (local), later `russh` (SSH) and `serialport` (serial).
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
npm run tauri build    # produces target/release/bundle/macos/ferrule.app
```

### exFAT note

If this repo lives on an exFAT volume (e.g. PandorasBox), the Rust `target/` is
redirected to local APFS via `.cargo/config.toml` — exFAT can't store the
symlinks inside a macOS `.app` bundle. `node_modules/` stays in-tree and installs
fine, just slower. Edit the `target-dir` path for your checkout.

## Roadmap

1. ✅ Local PTY loop (this)
2. SSH transport (`russh`) — one session, key + password auth
3. Serial transport (`serialport`) — enumerate `cu.*`, baud/parity/flow
4. Tabs + persisted session tree (TOML, folders)
5. Credential vault — **qsafe-backed**, unlocked once per app session
6. Broadcast input — type once, send to many selected sessions
7. Per-session logging + keyword highlighting
8. Device awareness — prompt detection, paste-guard, safe-mode banner
9. SFTP panel + optional MCP bridge to `netssh` / `golem`

### Known risk (prove early, step 2)

Old network gear negotiates legacy SSH (`diffie-hellman-group1-sha1`, `aes-cbc`,
`ssh-rsa` host keys) that `russh` may not offer by default. The transport layer
is designed pluggable: pure-Rust `russh`, or wrapping the system `ssh` binary
with explicit `-oKexAlgorithms=+...`. Prototype against a real old box before
committing.

### macOS serial gotcha

Use the `/dev/cu.*` device for outgoing connections, not `/dev/tty.*` (the latter
blocks on carrier-detect).

## Safe defaults & authorized use

ferrule is operator tooling for **authorized** network administration and
penetration testing of devices you own or have written permission to access.

- Credentials are never written to the repo or logged in plaintext; they live in
  a qsafe vault (step 5) and are held only in memory while unlocked.
- Session logs may capture sensitive output — they are gitignored and belong
  outside synced/world-readable locations.
- The paste-guard (step 8) exists to stop fat-fingered config pushes to live gear.

[`netssh`]: https://github.com/SP1R4
