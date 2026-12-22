<h1 align="center"><img src="docs/media/banner.png" alt="ferrule: the terminal that knows what device it is talking to" width="100%"></h1>
<p align="center"><em>Console it. Broadcast it. Prove it.</em><br/>
A network engineer's terminal: SSH, serial, Telnet and local shells in one window that knows what device it is talking to.</p>

<p align="center">
<a href="https://github.com/s-markakis/ferrule/actions/workflows/ci.yml"><img src="https://github.com/s-markakis/ferrule/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
<img src="https://img.shields.io/badge/version-0.3.0-black" alt="Version 0.3.0">
<img src="https://img.shields.io/badge/desktop-mac%20%7C%20linux%20%7C%20win-black" alt="Desktop">
<img src="https://img.shields.io/badge/tests-123%20frontend%20%2B%2067%20rust-brightgreen" alt="Tests">
<img src="https://img.shields.io/badge/Tauri%202-Rust%20%2B%20TypeScript-c63d1f" alt="Tauri 2, Rust and TypeScript">
</p>

<p align="center"><img src="docs/media/hero.png" alt="ferrule: three device tabs, the session tree, and a Cisco router's output under a live-device banner" width="920"></p>

> *A ferrule is the metal sleeve crimped onto the end of a console cable.*

## At a glance

| | |
|---|---|
| ![New session dialog](docs/media/new-session.png) | ![Broadcast bar over two selected tabs](docs/media/broadcast.png) |
| **Connect**: one form for SSH, Telnet, raw TCP, serial and local shells, with jump hosts and a switch for old gear. | **Broadcast**: one line to every selected tab, or one device at a time, stopping at the first that rejects it. |
| ![Config diff](docs/media/diff.png) | ![SFTP browser](docs/media/sftp.png) |
| **Prove the change**: capture the config before and after, and see only what really changed. | **Move files**: SFTP over the connection the tab already has, with no second login. |
| ![Command palette](docs/media/palette.png) | ![Dark theme](docs/media/dark.png) |
| **Find anything**: <kbd>⌘K</kbd> reaches every action, open tab and saved session. | **Light or dark**: the same palette in both, readable in a rack room or a meeting. |

**What makes it different**

- **It can take a change back.** A protected change is undone by the device unless you keep it, and ferrule tells you which neighbours, links and routes it cost.
- **It knows the device.** MikroTik RouterOS, Cisco IOS and Junos are recognised from their prompt, which drives the live-device banner, config capture and error detection.
- **It uses your OpenSSH.** SSH tabs run the system `ssh`, so your keys, agent, `known_hosts`, `ProxyJump` and `ssh_config` just work.
- **It slows you down where it matters.** Multi-line pastes wait for confirmation, production tabs are coloured, and a bad broadcast stops at the first device.
- **It keeps evidence.** Logs, recordings and config snapshots are owner-only, hashed, and can be sealed to the vault's key.

---

## Table of contents

1. [What is ferrule?](#what-is-ferrule)
2. [Install](#install)
3. [Tutorial 1: Connect to a device](#tutorial-1-connect-to-a-device)
4. [Tutorial 2: Change several devices safely](#tutorial-2-change-several-devices-safely)
5. [Tutorial 3: Prove a config change](#tutorial-3-prove-a-config-change)
6. [Tutorial 4: Make a change that undoes itself](#tutorial-4-make-a-change-that-undoes-itself)
7. [Feature reference](#feature-reference)
8. [Keyboard shortcuts](#keyboard-shortcuts)
9. [How it works (architecture)](#how-it-works-architecture)
10. [AI access: netssh, copilot, Claude Code](#ai-access-netssh-copilot-claude-code)
11. [Credential vault](#credential-vault)
12. [Safe defaults and authorized use](#safe-defaults-and-authorized-use)
13. [Tests](#tests)
14. [Project layout](#project-layout)
15. [Releasing](#releasing-macos)

---

## What is ferrule?

ferrule is a desktop terminal for people who look after network gear. It keeps
your devices in a **session tree**, opens each one in a **tab**, and adds what a
general terminal lacks: serial consoles with Break and XMODEM, broadcast with a
stop on error, config capture and diff, and an encrypted credential vault.

It is the human counterpart to [`netssh`], the SSH broker that AI agents drive.

| | macOS | Linux | Windows |
|---|---|---|---|
| Terminal, SSH, serial, tabs, broadcast, logging, macros, triggers | ✅ | ✅ | ✅ |
| Agent access and netssh console (Unix sockets) | ✅ | ✅ | not available |
| Credential vault (`qsafe`) | ✅ | ✅ | not available |

macOS is the primary target and the one tested by hand.

---

## Install

### Download (Apple Silicon Mac)

Get the `.dmg` from the [latest release](https://github.com/s-markakis/ferrule/releases/latest)
and drag ferrule to Applications.

The build is not notarized by Apple, so macOS blocks it the first time. Try to
open it once, then go to **System Settings → Privacy & Security → Open Anyway**.
The release notes give the SHA-256 of the file.

### Build from source

For Intel Macs, Linux and Windows, or if you prefer your own build. You need Rust
(stable), Node 20 or newer, and on macOS the Xcode command-line tools.

```sh
git clone https://github.com/s-markakis/ferrule
cd ferrule
npm install
npm run tauri build    # the .app and .dmg land in bundle/ under the Rust target directory
npm run tauri dev      # or: run it with a hot-reloaded frontend
```

`.cargo/config.toml` is not in git. If the repo lives on an exFAT volume, create
one that points `target-dir` at an APFS path: exFAT can't store the symlinks
inside a macOS `.app` bundle.

The vault needs `qsafe` on the machine; everything else works without it.

<details>
<summary><strong>Linux and Windows builds</strong></summary>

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

</details>

---

## Tutorial 1: Connect to a device

> Goal: a saved session you can open with one click.

1. **Try it quickly.** Type `admin@192.168.88.1` in **Quick connect** and press
   <kbd>Return</kbd>. `telnet://host` and `tcp://host:port` work there too.
2. **Or fill in the form.** **New session** covers every transport. For SSH, add a
   **jump host** if the device sits behind a bastion, and tick **Allow legacy
   algorithms** for gear that only speaks old key exchange.
3. **Say what it is.** Set **Environment** to prod, staging or lab. The tab and
   the pane carry that colour from then on.
4. **Keep it.** Tick **Save to sidebar** and give it a folder; `Hotel/Core` nests.
5. **Check the banner.** Once the prompt is recognised, the tab shows `IOS` or
   `ROS` and a **Live device** bar appears. Config capture needs that.

On a **serial** console, pick the port and speed in the same form. On macOS that
is the `/dev/cu.*` device.

---

## Tutorial 2: Change several devices safely

> Goal: send one line to many devices without repeating a mistake on all of them.

1. Open a tab per device and turn on **Broadcast** in the toolbar.
2. Click the broadcast icon on each tab that should take part. Selected tabs are
   outlined in red.
3. Type the line in the broadcast bar and choose how to send it:

| Key | What happens |
|---|---|
| <kbd>Return</kbd> | Every selected tab gets the line at once. |
| <kbd>⇧</kbd> <kbd>Return</kbd> | One device at a time. The next gets it only after the previous returns to a prompt without an error. |

```text
rolling send stopped at 192.0.2.10 (1/2): bad command name nosuchcommand (line 1 column 2) — 1 not sent
```

```mermaid
flowchart LR
    A["Line in the<br/>broadcast bar"] --> B["Send to<br/>next device"]
    B --> C{"Prompt back,<br/>no error?"}
    C -- yes --> D{"More<br/>devices?"}
    D -- yes --> B
    D -- no --> E["All accepted"]
    C -- no --> F["Stop: the rest<br/>never receive it"]
```

A **trigger** with the *Stop broadcast* action does the same for output you
describe with a regex.

---

## Tutorial 3: Prove a config change

> Goal: a before/after diff that shows the change and nothing else.

1. On the device's tab, press <kbd>⌘K</kbd> and run **Change window: capture BEFORE config**.
2. Make the change.
3. Run **Change window: capture AFTER config + diff**.

![Config diff](docs/media/diff.png)

⌘K → *Change window: capture BEFORE config* runs the right command for the
device (`terminal length 0` + `show running-config` on IOS, `/export` on
RouterOS), waits for the prompt, and saves a `<host>-<time>-before.txt`
snapshot. Make the change, then *capture AFTER config + diff*: it captures
again and opens the diff against the latest BEFORE for that host. Lines that
change on every capture (timestamps, byte counts, `ntp clock-period`) are kept
in the snapshot but ignored in the diff. It needs a recognised prompt, and
refuses in config mode.

RouterOS wraps `/export` to the width of the terminal. The snapshot keeps the
text as sent; the diff undoes the wrapping, so resizing the window between the
two captures doesn't show up as a change.

---

## Tutorial 4: Make a change that undoes itself

> Goal: change a remote router without the risk of locking yourself out.

1. On the device's tab, open *Tools → Protected change…* and say how many minutes you need.
   ferrule notes the state of the device, saves its config, and turns on the device's undo.
2. Make the change in the terminal. A bar above it counts down.
3. Press **Keep**. ferrule compares interfaces, addresses, routes, OSPF, BGP and ARP with how
   they were. If nothing was lost, the change stays. If something was, you see what, and
   choose between *Undo* and *Keep anyway*.

If time runs out, or you lose the connection, the change is undone.

| | Uses | If you are locked out |
|---|---|---|
| MikroTik | Safe Mode | RouterOS undoes it once it notices the session is dead: about 2 minutes on RouterOS 7.24 |
| Cisco IOS | `configure terminal revert timer` | the device undoes it when the timer ends. Needs a config archive (`archive`, then `path flash:cfg`) |
| Junos | `commit confirmed` | the device undoes it when the timer ends. Edits are not live until you press **Apply** |

**RouterOS can undo only its last 100 actions.** Beyond that Safe Mode undoes *nothing*, while
the prompt still says `<SAFE>`. ferrule checks for this and tells you; one `/import` or script
can use up all 100.

The MikroTik side is tested on real RouterOS 7.24. **Cisco and Junos are written from their
documentation and tested only against simulated devices**: try them in a lab first.

### The same change on many devices

*Tools → Staged rollout…* gives the commands to one device, checks it, and asks before it goes
on to the rest in small groups. A rejected line, a lost neighbour, link or route, or a device
that stops answering undoes that device and stops the rollout. Devices that already passed
keep the change.

---

## Feature reference

<details open>
<summary><strong>Sessions and tabs</strong></summary>

- Folders nest with `/` (`villa/core`); ▶ on a folder opens everything in it.
- The filter box narrows the tree by name, host or folder.
- ⌘K → *Sessions: import hosts from ~/.ssh/config* adds the concrete `Host`
  aliases under an `ssh_config` folder. They connect to the **alias**, so
  OpenSSH applies its own HostName / User / Port / ProxyJump / IdentityFile.
  `Include`d files are not followed.
- **Tabs**: drag to reorder, double-click to rename, ⟳ to reconnect a closed one.
- **Split**: two sessions side by side.
- **Workspace restore**: open tabs and the split come back at the next launch.
- **Auto-reconnect** (opt-in, *Settings → Reconnect dropped sessions*): up to 5 tries
  with growing delays, never after a clean logout.

</details>

<details>
<summary><strong>SSH, jump hosts and old gear</strong></summary>

Host, user and jump strings come from the New session dialog, the quick connect field, `sessions.toml` and the
restored workspace — files that can be imported or hand-edited. `sshargs.rs` is
the one place they become argv for ssh, sftp and tunnels: hosts are
allowlisted, nothing may begin with `-` or carry whitespace, and the destination
always follows `--`, so a host such as `-oProxyCommand=…` is rejected instead of
being parsed as an option.

**Jump hosts** map to ssh's `-J`; separate several with commas.

Old network gear negotiates legacy SSH (`diffie-hellman-group1-sha1`, `aes-cbc`,
`ssh-rsa` host keys). Running the system `ssh` binary resolves this: the `legacy`
toggle appends, with `+`, the SHA-1 kex / CBC ciphers / `ssh-rsa` host-key &
pubkey algorithms to OpenSSH's modern defaults. Verified against OpenSSH 10.3p1
(all compiled in). **`ssh-dss` is intentionally excluded** — OpenSSH 10.x removed
it, and one unknown token makes the whole option fatal (`Bad key types`), which
would break every legacy connect. A DSA-only host needs an older `ssh` binary.

</details>

<details>
<summary><strong>Serial, Telnet and raw TCP</strong></summary>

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
- **macOS**: use the `/dev/cu.*` device for outgoing connections, not `/dev/tty.*` (the latter
blocks on carrier-detect).

Type `telnet://host[:port]` or `tcp://host:port` in the target field. Telnet
negotiates echo, window size and terminal type and refuses everything else;
`tcp://` is a transparent socket, for terminal servers that expose a console
port. **Both are cleartext** — everything typed, passwords included, is readable
on the wire — so they exist for lab and legacy gear, and the vault never
auto-fills a login on them.

</details>

<details>
<summary><strong>Broadcast</strong></summary>

In the broadcast bar, ↵ sends the line to every selected tab at once; **⇧↵
sends it one device at a time**. Each device has to come back to a prompt
without rejecting the line (`% Invalid input`, `bad command name`, …) before
the next one receives it, so a bad command stops at the first device instead of
landing on all of them. The status bar reports where it stopped and how many
were not sent. A device whose prompt isn't recognised stops the roll.

</details>

<details>
<summary><strong>SFTP and tunnels</strong></summary>

*Session → Browse files (SFTP)…* opens a file browser for the active SSH tab: navigate the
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

*Tools → Tunnels…* opens local (`-L`), remote (`-R`) and SOCKS (`-D`) forwards.

</details>

<details>
<summary><strong>Scheduled backups and drift</strong></summary>

*Tools → Backups and drift…* is a front end to [`router-backup`](https://github.com/s-markakis/router-backup-orchestrator), a separate command-line
tool that backs up router configs and encrypts them. ferrule reads its device list and
history, and runs it when you ask; it never reads the device passwords stored there.

- **Changed** marks a device whose config differs from the one you last marked as
  reviewed. The status bar shows how many there are.
- **Show what changed** compares the two, leaving out lines that differ in every
  export, such as timestamps. The diff is the real config, so it can show secrets.
- **Schedule** sets how often a device is backed up. The schedule only runs while
  `router-backup scheduler` is running, and the panel says so when it isn't.
- If the backup key has a passphrase, ferrule asks for it and forgets it when you
  close the panel.

Without `router-backup` installed, nothing else in ferrule is affected.

</details>

<details>
<summary><strong>Tables</strong></summary>

*Tools → Tables…* reads interfaces, addresses, routes, OSPF neighbours, BGP sessions or ARP
from the active device, or from all open ones, into one table you can sort, filter and copy as
CSV. **Only differences** hides the rows that are the same on every device. Above 2000 routes
it shows only the count.

</details>

<details>
<summary><strong>Automation: macros, triggers, snippets</strong></summary>

- **Macros**: scripted sequences, one step per line, `command  @@ expect-regex`. Each
  step waits for the device to print its pattern (15 s) and a wrong prompt aborts the run.
- **Triggers**: a regex on output lines that acts. *Alert* shows a notice; *Stop
  broadcast* halts a broadcast the moment one target errors.
- **Snippets**: saved commands scoped to the active device type, sent through the
  paste-guard.

</details>

<details>
<summary><strong>Logs, recordings and snapshots</strong></summary>

- **Session logs**: raw bytes, or plain text with a UTC timestamp per line. A saved
  session can start logging by itself.
- **Recordings**: asciinema `.cast` files; replay with `asciinema play`.
- **Config snapshots**: diff any two, line by line.
- **Logs & recordings…** in the Tools menu views, reveals and replays them.
- Files are created owner-only and hashed; see
  [Safe defaults](#safe-defaults-and-authorized-use) for sealing and folders.

</details>

---

## Keyboard shortcuts

Shown for macOS. On Linux and Windows use <kbd>Ctrl</kbd> <kbd>Shift</kbd> in
place of <kbd>⌘</kbd>.

| Key | Action |
|---|---|
| <kbd>⌘K</kbd> | Command palette |
| <kbd>⌘T</kbd> / <kbd>⌘W</kbd> | New local tab / close tab |
| <kbd>⌘1</kbd> to <kbd>⌘9</kbd> | Switch tab |
| <kbd>⌘F</kbd> | Search the scrollback |
| <kbd>⌘↑</kbd> / <kbd>⌘↓</kbd> | Previous / next device prompt |
| <kbd>⌘D</kbd> / <kbd>⌘↵</kbd> | Split / focus the other pane |
| <kbd>⌘B</kbd> | Show or hide the sidebar |
| <kbd>⌘+</kbd> / <kbd>⌘−</kbd> / <kbd>⌘0</kbd> | Terminal font size |

Everything is also in the **Session**, **Tools** and **Settings** menus. A narrow
window drops the toolbar shortcuts first and floats the sidebar over the terminal,
so nothing becomes unreachable. While a dialog is open, shortcuts and typing stay
in it.

---

## How it works (architecture)

```mermaid
flowchart LR
    subgraph UI["Webview: TypeScript, xterm.js"]
        T["Tabs, tree, dialogs"]
    end
    subgraph RS["Backend: Rust, Tauri 2"]
        R["Session map"]
        V["qsafe vault"]
        C["Control socket"]
    end
    T -- "pty_write, pty_resize" --> R
    R -- "pty://data, pty://exit" --> T
    R --> P["Local shell and<br/>system ssh, in a PTY"]
    R --> S["Serial port"]
    R --> N["Telnet, raw TCP"]
    V -. "types a stored password<br/>at ssh's prompt" .-> P
    A["Claude Code, over MCP"] -. "off by default" .-> C
    C -.-> R
```

- **Every transport is a byte pipe.** Sessions implement one `Transport` trait, so
  the frontend never learns what is behind a tab.
- **SSH is the system `ssh` binary** in a PTY. Prompts, host keys and agents are
  OpenSSH's own.
- **No framework in the UI**: Vite, TypeScript and [xterm.js](https://xtermjs.org)
  with its WebGL renderer, in a [Tauri 2](https://tauri.app) window.

---

## AI access: netssh, copilot, Claude Code

All three are optional. Agent access is off at every launch.

### netssh console and copilot

ferrule is the human front-end; [`netssh`] is the AI-drivable SSH broker whose
background daemon holds live device sessions, and `golem` is the local agent
that drives them through netssh's MCP server. ferrule's backend speaks the
**same 0600 Unix-socket, line-delimited-JSON protocol** the daemon uses, so a
session is shared: what golem opens and drives, you can watch and drive here,
and vice versa.

The **netssh console pane** (Tools → *netssh console*) 
lists the daemon's live sessions (`sessions`), and runs a command against the
selected one (`run`), showing cleaned output. It's command-oriented (not a raw
PTY), so it's a console, not an xterm tab. Socket path: `$NETSSH_SOCK`, else
`$XDG_STATE_HOME/netssh/d.sock`, else `~/.local/state/netssh/d.sock`.

**Copilot** (*Tools → Copilot*): a local-model copilot — explain / suggest-next /
diagnose-fix / generate-config — over the active tab's output (selection, else
recent scrollback) and detected device. It calls the *same* OpenAI-compatible
endpoint golem uses, honouring `GOLEM_BASE_URL` / `GOLEM_MODEL` /
`GOLEM_API_KEY` (ollama at `127.0.0.1:11434/v1`, `qwen2.5-coder:14b` by
default), so the model never leaves the box. A generated config's code block
goes back to the terminal through the paste-guard with one click.

### Give Claude Code access to the sessions

The reverse direction: expose ferrule's own live tabs so **Claude Code** can see
and drive them. ferrule's backend serves a 0600 Unix **control socket**
(`$FERRULE_SOCK`, else `<app config dir>/control.sock`) with the same
line-delimited-JSON framing (`ping`/`sessions`/`read`/`send`). `mcp/ferrule_mcp.py`
is a stdio MCP server (FastMCP, needs the `mcp` package) that relays it as three
tools: `list_sessions`, `read_session` (recent output, ANSI stripped by default),
`send_keys`.

```sh
claude mcp add ferrule -- python3 /path/to/ferrule/mcp/ferrule_mcp.py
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

---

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

---

## Safe defaults and authorized use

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
- **Signed chain:** each finished file also gets a line in `chain.jsonl` that includes the
  hash of the line before. *Tools → Logs & recordings… → Verify* finds files that were changed,
  removed or added, and lines that were edited. **Sign…** signs the chain with an ML-DSA-87 key
  (through `qsafe`), so it can't be rebuilt without your passphrase. It doesn't prove the
  computer's clock was right, or that everything was recorded, and files captured after the
  last signature are not covered by it. To let someone else check, give them the key's
  fingerprint separately from the folder.
- **Evidence directory:** ⌘K → *Evidence: set directory (engagement folder)…*
  sends captures to `<dir>/ferrule/{logs,casts,configs}` instead of the app
  config dir. The directory must already exist; if it is missing at launch (an
  unmounted disk) captures go to the default until it is back. Choose somewhere
  that isn't synced or world-readable.
- **Readable logs:** ⌘K → *Toggle logging — plain text + timestamps* writes
  escape-free text with a UTC timestamp per line (`.txt`) instead of raw bytes.
- Agent access (the control socket) is off at every launch — see above.
- **No update check unless you ask.** *Settings → Check for updates at launch* is off by
  default. When on, or with *Check for updates now*, ferrule asks GitHub for the latest
  version number. It never downloads or installs anything; the notice opens the release page.
- The copilot sends terminal context over plain HTTP, so it refuses an endpoint
  that isn't on this machine unless `GOLEM_ALLOW_REMOTE=1` is set.
- Auto-reconnect retries a dropped link at most 5 times, never after a clean
  logout, and the count only resets after a connection that really came up.
- The webview runs under a Content-Security-Policy (`tauri.conf.json`): no
  remote scripts, no inline script.
- The paste-guard holds any multi-line paste for confirmation before it reaches
  a session — the worst case being a config block fanned out to a broadcast
  group of live routers. On by default; single-line pastes always pass through.

---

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
and skips itself where qsafe isn't installed. Another starts a private `sshd` on
127.0.0.1 with generated keys, moves real files over SFTP and sends traffic through
local, remote and SOCKS tunnels. The frontend (`vitest`) covers the
pure modules: prompt detection, keyword highlighting, the wire decoding and
auto-reconnect policy, and the type/target/newline helpers. DOM/Tauri/xterm-bound
code (manager, session, transports) is exercised by running the app.

**Smoke test** — `scripts/smoke.py` launches the real app against a throwaway
home directory with a stand-in shell, a fake telnet server and a virtual serial port. Each asks the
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

`node scripts/readme-media.mjs` regenerates the pictures in this file from the real
UI and made-up devices.

---

## Project layout

```text
src/                  frontend
  main.ts             wiring: toolbar, menus, dialogs, shortcuts
  manager.ts          tabs, split, broadcast, reconnect
  session.ts          one terminal and its session
  detect.ts           device from prompt
  capture.ts, diff.ts config capture and comparison
  protect.ts          undo protection per vendor
  tables.ts, checks.ts device tables, and before/after comparison
  rollout.ts          one device first, then the rest
src-tauri/src/        backend
  transport.rs        the byte-pipe trait
  pty.rs, serial.rs, tcp.rs, xmodem.rs
  sshargs.rs          the one place a target becomes ssh arguments
  vault.rs, evidence.rs, chain.rs
  backup.rs, update.rs
  control.rs          socket for agent access
mcp/                  MCP server that relays the control socket
scripts/              layout check, smoke test, release, README pictures
```

---

## Releasing (macOS)

`scripts/release-macos.sh` builds the signed, notarized `.app` and `.dmg`. It
refuses to run unless the Developer ID identity and notarization credentials are
in the environment (`APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`,
`APPLE_TEAM_ID`), then verifies the result with `codesign`, `spctl` and
`stapler`.

v0.2.0 and v0.3.0 did not go through it: they are ad-hoc signed and not notarized, because
there is no Developer ID certificate yet. A release like that must say so in its
notes, with the **Open Anyway** steps and the SHA-256.

---

## License

[MIT](LICENSE)

[`netssh`]: https://github.com/SP1R4
