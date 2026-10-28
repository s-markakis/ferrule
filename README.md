# ferrule

A network engineer's terminal — local shells, SSH, and **serial console** in one
window, with a session tree, broadcast-to-many, and device awareness
(MikroTik/Cisco/UniFi). The front-end to the [`netssh`] broker; the human
counterpart to the AI-drivable path.

> *A ferrule is the metal sleeve crimped onto the end of a console cable.*

## Status

**Steps 1–2: local shell + SSH.** A Tauri 2 window hosting xterm.js over a
single PTY session. Step 1 drove a local shell; step 2 adds SSH by running the
**system `ssh` binary** under the same PTY — so ferrule inherits everything the
user's OpenSSH does (legacy kex/ciphers, `known_hosts`, keys, ssh-agent,
`ProxyJump`, `ssh_config`) for almost no code. A connect bar (`user@host[:port]`,
`legacy` toggle, SSH / local buttons) drives it.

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
npm run tauri build    # produces target/release/bundle/macos/ferrule.app
```

### exFAT note

If this repo lives on an exFAT volume (e.g. PandorasBox), the Rust `target/` is
redirected to local APFS via `.cargo/config.toml` — exFAT can't store the
symlinks inside a macOS `.app` bundle. `node_modules/` stays in-tree and installs
fine, just slower. Edit the `target-dir` path for your checkout.

## Roadmap

1. ✅ Local PTY loop
2. ✅ SSH transport — system `ssh` under a PTY; auth/host-key prompts handled
   interactively by ssh itself; `legacy` toggle for old gear
3. Serial transport (`serialport`) — enumerate `cu.*`, baud/parity/flow
4. Tabs + persisted session tree (TOML, folders)
5. Credential vault — **qsafe-backed**, unlocked once per app session
6. Broadcast input — type once, send to many selected sessions
7. Per-session logging + keyword highlighting
8. Device awareness — prompt detection, paste-guard, safe-mode banner
9. SFTP panel + optional MCP bridge to `netssh` / `golem`

### Legacy SSH (the step-2 risk, now resolved)

Old network gear negotiates legacy SSH (`diffie-hellman-group1-sha1`, `aes-cbc`,
`ssh-rsa` host keys). Running the system `ssh` binary resolves this: the `legacy`
toggle appends, with `+`, the SHA-1 kex / CBC ciphers / `ssh-rsa` host-key &
pubkey algorithms to OpenSSH's modern defaults. Verified against OpenSSH 10.3p1
(all compiled in). **`ssh-dss` is intentionally excluded** — OpenSSH 10.x removed
it, and one unknown token makes the whole option fatal (`Bad key types`), which
would break every legacy connect. A DSA-only host needs an older `ssh` binary.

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
