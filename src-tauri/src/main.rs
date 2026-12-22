// Prevents an extra console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// Only the Unix socket calls the dispatcher (see control::start); it still
// compiles on Windows so its tests run there.
#[cfg_attr(not(unix), allow(dead_code))]
mod backup;
mod chain;
mod control;
mod copilot;
mod evidence;
mod netssh;
mod pty;
mod serial;
mod sessions;
mod sftp;
mod snippets;
mod sshargs;
mod sshconfig;
#[cfg(all(test, unix))]
mod sshd_test;
mod tcp;
mod textlog;
mod transport;
mod tunnels;
mod update;
mod vault;
mod xmodem;

use control::Agent;
use copilot::copilot_ask;
use netssh::{netssh_run, netssh_sessions, netssh_up};
use portable_pty::CommandBuilder;
use pty::{AutoLogin, PtySession};
use serde::Serialize;
use serial::SerialSession;
use sessions::SavedSession;
use snippets::Snippet;
use sshargs::{Mux, Target};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{Emitter, Manager, State};
use transport::Transport;
use tunnels::{TunnelInfo, TunnelReq, Tunnels};
use vault::Vault;

/// Live sessions, keyed by the tab id the frontend assigns. Removing an entry
/// drops its `Transport`, whose `Drop` tears down the reader/child.
struct AppState {
    // Arc so the control-socket listener thread can share them with the Tauri
    // command handlers. The values are Arc too: a handler clones the session
    // out and releases this lock before any blocking I/O, so one stalled PTY
    // can't freeze every other tab.
    sessions: control::Sessions,
    /// Agent-access policy and per-tab labels, shared with the control socket.
    agent: Arc<Agent>,
    /// tab id -> the control socket of that tab's ssh, for sftp/tunnels to ride.
    ctl: Mutex<HashMap<String, PathBuf>>,
    seq: AtomicU64,
    /// Running file transfers: tab id -> cancel flag.
    xfers: Mutex<HashMap<String, Arc<std::sync::atomic::AtomicBool>>>,
    /// Prod-send confirmations awaiting the operator's answer.
    confirms: Arc<Mutex<HashMap<u64, SyncSender<bool>>>>,
}

impl AppState {
    fn get(&self, id: &str) -> Option<Arc<dyn Transport>> {
        self.sessions.lock().unwrap().get(id).cloned()
    }

    fn insert(&self, id: String, s: Arc<dyn Transport>) {
        self.sessions.lock().unwrap().insert(id, s);
    }

    /// The live control socket of tab `via`, if it has one right now.
    fn ctl_of(&self, via: Option<&str>) -> Option<PathBuf> {
        let p = self.ctl.lock().unwrap().get(via?)?.clone();
        p.exists().then_some(p)
    }
}

fn local_shell_cmd() -> CommandBuilder {
    #[cfg(windows)]
    {
        let shell = std::env::var("COMSPEC").unwrap_or_else(|_| "powershell.exe".into());
        let mut cmd = CommandBuilder::new(shell);
        if let Ok(home) = std::env::var("USERPROFILE") {
            cmd.cwd(home);
        }
        cmd
    }
    #[cfg(not(windows))]
    {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
        let mut cmd = CommandBuilder::new(shell);
        if let Ok(home) = std::env::var("HOME") {
            cmd.cwd(home);
        }
        cmd
    }
}

fn ssh_path() -> String {
    #[cfg(windows)]
    {
        // Windows 10+ ships OpenSSH here; otherwise fall back to PATH.
        let p = r"C:\Windows\System32\OpenSSH\ssh.exe";
        if std::path::Path::new(p).exists() {
            return p.into();
        }
        "ssh.exe".into()
    }
    #[cfg(not(windows))]
    {
        for p in [
            "/usr/bin/ssh",
            "/opt/homebrew/bin/ssh",
            "/usr/local/bin/ssh",
        ] {
            if std::path::Path::new(p).exists() {
                return p.into();
            }
        }
        "ssh".into()
    }
}

/// A per-session token for the auth marker. Not a secret from the local user
/// (it is in ssh's argv) — it only has to be unguessable by the remote host.
fn nonce() -> String {
    use std::hash::{BuildHasher, Hasher};
    let mut out = String::new();
    for _ in 0..2 {
        let mut h = std::collections::hash_map::RandomState::new().build_hasher();
        h.write_u64(stamp_ms());
        out.push_str(&format!("{:016x}", h.finish()));
    }
    out
}

#[tauri::command]
fn pty_spawn(
    id: String,
    rows: u16,
    cols: u16,
    app: tauri::AppHandle,
    state: State<AppState>,
) -> Result<(), String> {
    let s = PtySession::spawn(id.clone(), local_shell_cmd(), rows, cols, app, None, None)
        .map_err(|e| e.to_string())?;
    state.insert(id, Arc::new(s));
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn ssh_connect(
    id: String,
    host: String,
    port: Option<u16>,
    user: Option<String>,
    legacy: bool,
    jump: Option<String>,
    cred_id: Option<String>,
    rows: u16,
    cols: u16,
    app: tauri::AppHandle,
    state: State<AppState>,
    vault: State<Mutex<Vault>>,
) -> Result<(), String> {
    let target = Target {
        host: &host,
        user: user.as_deref(),
        port,
        legacy,
        jump: jump.as_deref(),
    };
    let via_jump = jump.as_deref().is_some_and(|j| !j.trim().is_empty());

    // A fresh control socket per spawn, so a reconnect never collides with the
    // socket of the process it replaces.
    let ctl = sshargs::control_path(&format!(
        "{}x{}",
        state.seq.fetch_add(1, Ordering::Relaxed),
        id
    ));
    let mut args = target.options("-p", ctl.as_deref().map_or(Mux::None, Mux::Master))?;

    // Keepalive: probe every 30s, give up after 3 misses (~90s). Surfaces a
    // dead link as a clean exit (→ reconnect ⟳ / auto-reconnect) instead of a
    // tab wedged on a silently-dropped TCP session.
    for opt in ["ServerAliveInterval=30", "ServerAliveCountMax=3"] {
        args.push("-o".into());
        args.push(opt.into());
    }

    // A stored password for this target is typed at ssh's password prompt (see
    // pty::AutoLogin). It never leaves the backend; the frontend only ever
    // gets to *set* it. LocalCommand runs once the login has succeeded and
    // prints the marker that disarms the auto-login for good.
    let secret = cred_id
        .as_deref()
        .and_then(|cid| vault.lock().unwrap().get(cid));
    let login = secret.map(|secret| {
        let nonce = nonce();
        args.push("-o".into());
        args.push("PermitLocalCommand=yes".into());
        args.push("-o".into());
        args.push(format!("LocalCommand={}", pty::auth_marker_command(&nonce)));
        AutoLogin::new(
            secret,
            host.trim(),
            via_jump,
            &nonce,
            std::time::Instant::now(),
        )
    });

    // ssh handles its own host-key prompt and auth interactively in the PTY.
    let mut cmd = CommandBuilder::new(ssh_path());
    cmd.args(target.finish(args)?);

    let s = PtySession::spawn(id.clone(), cmd, rows, cols, app, login, ctl.clone())
        .map_err(|e| e.to_string())?;
    match ctl {
        Some(p) => state.ctl.lock().unwrap().insert(id.clone(), p),
        None => state.ctl.lock().unwrap().remove(&id),
    };
    state.insert(id, Arc::new(s));
    Ok(())
}

#[tauri::command]
fn list_serial_ports() -> Result<Vec<String>, String> {
    let ports = serialport::available_ports().map_err(|e| e.to_string())?;
    let mut names: Vec<String> = ports
        .into_iter()
        .map(|p| p.port_name)
        // On macOS prefer the callout device: /dev/tty.* blocks on carrier
        // detect. (Linux ttyUSB0/ttyACM0 have no dot, so they're kept.)
        .filter(|n| !n.contains("/tty."))
        .collect();
    names.sort();
    Ok(names)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn serial_connect(
    id: String,
    path: String,
    baud: u32,
    data_bits: Option<u8>,
    parity: Option<String>,
    stop_bits: Option<u8>,
    flow_control: Option<String>,
    app: tauri::AppHandle,
    state: State<AppState>,
) -> Result<(), String> {
    let s = SerialSession::open(
        id.clone(),
        &path,
        baud,
        data_bits,
        parity.as_deref(),
        stop_bits,
        flow_control.as_deref(),
        app,
    )
    .map_err(|e| e.to_string())?;
    state.insert(id, Arc::new(s));
    Ok(())
}

#[tauri::command]
fn pty_write(id: String, data: String, state: State<AppState>) -> Result<(), String> {
    if let Some(s) = state.get(&id) {
        s.write(data.as_bytes()).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The frontend has rendered `n` more bytes of this session's output.
#[tauri::command]
fn pty_ack(id: String, n: usize, state: State<AppState>) {
    if let Some(s) = state.get(&id) {
        s.ack(n);
    }
}

#[tauri::command]
fn pty_resize(id: String, rows: u16, cols: u16, state: State<AppState>) -> Result<(), String> {
    if let Some(s) = state.get(&id) {
        s.resize(rows, cols).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn session_close(id: String, state: State<AppState>) {
    // Dropping the removed Transport tears down its reader/child (and its log).
    state.sessions.lock().unwrap().remove(&id);
    state.ctl.lock().unwrap().remove(&id);
    state.agent.tabs.lock().unwrap().remove(&id);
}

/// Update what the control socket knows about a tab: its label, environment
/// tag, and whether it is shared with the agent. Absent fields are left alone.
#[tauri::command]
fn session_meta(
    id: String,
    label: Option<String>,
    env: Option<String>,
    agent: Option<bool>,
    state: State<AppState>,
) {
    let mut tabs = state.agent.tabs.lock().unwrap();
    let t = tabs.entry(id).or_default();
    if let Some(l) = label {
        t.label = l;
    }
    if let Some(e) = env {
        t.env = e;
    }
    if let Some(a) = agent {
        t.agent = a;
    }
}

#[derive(Serialize)]
struct AgentState {
    enabled: bool,
    send: bool,
}

#[tauri::command]
fn agent_state(state: State<AppState>) -> AgentState {
    AgentState {
        enabled: state.agent.enabled.load(Ordering::Relaxed),
        send: state.agent.send.load(Ordering::Relaxed),
    }
}

/// Turn agent access on/off and choose read-only vs read+send. Not persisted:
/// every launch starts with it off.
#[tauri::command]
fn agent_set(enabled: bool, send: bool, state: State<AppState>) {
    state.agent.enabled.store(enabled, Ordering::Relaxed);
    state.agent.send.store(enabled && send, Ordering::Relaxed);
}

/// The operator's answer to an `agent://confirm` prompt.
#[tauri::command]
fn agent_confirm(req: u64, allow: bool, state: State<AppState>) {
    if let Some(tx) = state.confirms.lock().unwrap().remove(&req) {
        let _ = tx.send(allow);
    }
}

fn sanitize(name: &str) -> String {
    let s: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if s.is_empty() {
        "session".into()
    } else {
        s
    }
}

/// Start teeing the session's raw output to a file under the app's logs dir
/// (0700). Returns the log path. Logs can hold sensitive output, so they live
/// outside the repo and synced locations by default.
#[tauri::command]
fn log_start(
    id: String,
    name: String,
    plain: Option<bool>,
    app: tauri::AppHandle,
    state: State<AppState>,
) -> Result<String, String> {
    // `plain`: readable text with a timestamp per line, instead of raw bytes.
    let plain = plain.unwrap_or(false);
    let ext = if plain { "txt" } else { "log" };
    let path = evidence_dir(&app, "logs")?.join(format!("{}-{}.{ext}", sanitize(&name), stamp()));
    let path_str = path.to_string_lossy().into_owned();
    let s = state.get(&id).ok_or("no such session")?;
    s.set_log(Some(&path_str), plain)
        .map_err(|e| e.to_string())?;
    Ok(path_str)
}

#[tauri::command]
fn log_stop(id: String, state: State<AppState>) -> Result<(), String> {
    if let Some(s) = state.get(&id) {
        s.set_log(None, false).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The directory for one kind of evidence: under the chosen evidence root (an
/// engagement folder) when one is set, else under the app config dir.
fn evidence_dir(app: &tauri::AppHandle, sub: &str) -> Result<PathBuf, String> {
    let base = match evidence::root() {
        Some(r) => {
            std::fs::create_dir_all(&r).map_err(|e| e.to_string())?;
            evidence::private_dir(&r);
            r
        }
        None => app.path().app_config_dir().map_err(|e| e.to_string())?,
    };
    let dir = base.join(sub);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    evidence::private_dir(&dir);
    Ok(dir)
}

fn stamp_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Filename timestamp: seconds, plus milliseconds so two captures of the same
/// session within one second get distinct files.
fn stamp() -> String {
    let ms = stamp_ms();
    format!("{}.{:03}", ms / 1000, ms % 1000)
}

/// Start an asciinema cast recording of the session (replayable evidence).
#[tauri::command]
fn cast_start(
    id: String,
    name: String,
    cols: u16,
    rows: u16,
    app: tauri::AppHandle,
    state: State<AppState>,
) -> Result<String, String> {
    let path = evidence_dir(&app, "casts")?.join(format!("{}-{}.cast", sanitize(&name), stamp()));
    let path_str = path.to_string_lossy().into_owned();
    let s = state.get(&id).ok_or("no such session")?;
    s.set_cast(Some(&path_str), cols, rows)
        .map_err(|e| e.to_string())?;
    Ok(path_str)
}

#[tauri::command]
fn cast_stop(id: String, state: State<AppState>) -> Result<(), String> {
    if let Some(s) = state.get(&id) {
        s.set_cast(None, 0, 0).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn sessions_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("sessions.toml"))
}

#[tauri::command]
fn sessions_load(app: tauri::AppHandle) -> Result<Vec<SavedSession>, String> {
    sessions::load(&sessions_path(&app)?).map_err(|e| e.to_string())
}

#[tauri::command]
fn sessions_save(app: tauri::AppHandle, sessions: Vec<SavedSession>) -> Result<(), String> {
    sessions::save(&sessions_path(&app)?, &sessions).map_err(|e| e.to_string())
}

fn snippets_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(|e| e.to_string())?
        .join("snippets.toml"))
}

#[tauri::command]
fn snippets_load(app: tauri::AppHandle) -> Result<Vec<Snippet>, String> {
    snippets::load(&snippets_path(&app)?).map_err(|e| e.to_string())
}

#[tauri::command]
fn snippets_save(app: tauri::AppHandle, snippets: Vec<Snippet>) -> Result<(), String> {
    snippets::save(&snippets_path(&app)?, &snippets).map_err(|e| e.to_string())
}

/// A generic frontend-owned JSON blob (workspace layout, macros, triggers).
/// The backend stays dumb about the shape — it only persists the string under a
/// validated key, so one primitive serves every frontend-defined store.
fn valid_blob_key(key: &str) -> bool {
    !key.is_empty() && key.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
}

fn blob_path(app: &tauri::AppHandle, key: &str) -> Result<PathBuf, String> {
    if !valid_blob_key(key) {
        return Err("invalid key".into());
    }
    Ok(app
        .path()
        .app_config_dir()
        .map_err(|e| e.to_string())?
        .join(format!("{key}.json")))
}

#[tauri::command]
fn blob_load(app: tauri::AppHandle, key: String) -> Result<String, String> {
    let path = blob_path(&app, &key)?;
    if !path.exists() {
        return Ok(String::new());
    }
    std::fs::read_to_string(&path).map_err(|e| e.to_string())
}

#[tauri::command]
fn blob_save(app: tauri::AppHandle, key: String, data: String) -> Result<(), String> {
    let path = blob_path(&app, &key)?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    write_private(&path, data.as_bytes())
}

/// Write a whole file, owner-only.
fn write_private(path: &std::path::Path, data: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let mut f = evidence::create_private(path, false).map_err(|e| e.to_string())?;
    f.write_all(data).map_err(|e| e.to_string())
}

#[derive(Serialize)]
struct EvidenceFile {
    name: String,
    path: String,
    size: u64,
    mtime: u64,
}

fn evidence_kind(kind: &str) -> Result<&'static str, String> {
    match kind {
        "logs" => Ok("logs"),
        "casts" => Ok("casts"),
        "configs" => Ok("configs"),
        _ => Err("unknown evidence kind".into()),
    }
}

/// Save a config snapshot (the current scrollback of a device tab) under the
/// 0700 `configs` dir, for later diffing. Named `<host>-<stamp>.txt` so
/// snapshots of the same device sort and group together.
#[tauri::command(async)]
fn snapshot_save(
    host: String,
    text: String,
    tag: Option<String>,
    app: tauri::AppHandle,
) -> Result<String, String> {
    // `tag` marks a change-window capture: `<host>-<stamp>-before.txt`.
    let tag = tag
        .map(|t| format!("-{}", sanitize(&t)))
        .unwrap_or_default();
    let path =
        evidence_dir(&app, "configs")?.join(format!("{}-{}{tag}.txt", sanitize(&host), stamp()));
    write_private(&path, text.as_bytes())?;
    let stored = evidence::finish(&path).map_err(|e| format!("{e:#}"))?;
    // The file name: what evidence_read / the diff view address it by.
    Ok(stored
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default())
}

#[derive(Serialize)]
struct EvidenceRoot {
    /// The directory the operator chose, if any.
    chosen: Option<String>,
    /// Where evidence is actually going right now.
    active: String,
}

fn evidence_root_file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(|e| e.to_string())?
        .join("evidence-dir"))
}

#[tauri::command]
fn evidence_dir_get(app: tauri::AppHandle) -> Result<EvidenceRoot, String> {
    let chosen = std::fs::read_to_string(evidence_root_file(&app)?)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let active = match evidence::root() {
        Some(r) => r,
        None => app.path().app_config_dir().map_err(|e| e.to_string())?,
    };
    Ok(EvidenceRoot {
        chosen,
        active: active.to_string_lossy().into_owned(),
    })
}

/// Send logs / casts / snapshots to `<dir>/ferrule/` (an engagement's evidence
/// folder) instead of the app config dir. An empty `dir` resets to the default.
#[tauri::command]
fn evidence_dir_set(dir: String, app: tauri::AppHandle) -> Result<String, String> {
    let file = evidence_root_file(&app)?;
    if dir.trim().is_empty() {
        let _ = std::fs::remove_file(&file);
        evidence::set_root(None);
        return Ok(String::new());
    }
    let root = evidence::check_root(&dir).map_err(|e| e.to_string())?;
    write_private(&file, dir.trim().as_bytes())?;
    evidence::set_root(Some(root.clone()));
    Ok(root.to_string_lossy().into_owned())
}

#[derive(Serialize)]
struct Fleet {
    devices: Vec<backup::Device>,
    /// The router-backup command, if there is one to run.
    command: Option<PathBuf>,
    /// rbo's key is wrapped with a passphrase.
    locked: bool,
    scheduler: Option<bool>,
}

fn rbo_file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("rbo-command"))
}

fn rbo_command(app: &tauri::AppHandle) -> Option<PathBuf> {
    let chosen = std::fs::read_to_string(rbo_file(app).ok()?).ok();
    backup::find(chosen.as_deref().map(str::trim).filter(|s| !s.is_empty()))
}

#[tauri::command(async)]
fn backup_fleet(app: tauri::AppHandle) -> Result<Fleet, String> {
    let root = backup::root().ok_or("no home directory")?;
    Ok(Fleet {
        devices: backup::fleet(&root).map_err(|e| format!("{e:#}"))?,
        command: rbo_command(&app),
        locked: backup::needs_passphrase(&root),
        scheduler: backup::scheduler_running(),
    })
}

#[tauri::command(async)]
fn backup_run(
    name: String,
    action: backup::Action,
    pass: Option<String>,
    app: tauri::AppHandle,
) -> Result<String, String> {
    let pass = pass.map(zeroize::Zeroizing::new);
    let root = backup::root().ok_or("no home directory")?;
    let bin = rbo_command(&app).ok_or("the router-backup command was not found")?;
    backup::run(
        &bin,
        &root,
        &name,
        &action,
        pass.as_ref().map(|p| p.as_str()),
    )
    .map_err(|e| format!("{e:#}"))
}

/// Remember where router-backup is. Empty goes back to the usual places.
#[tauri::command]
fn backup_locate(path: String, app: tauri::AppHandle) -> Result<(), String> {
    let p = std::path::Path::new(&path);
    if !(path.is_empty() || p.is_absolute() && p.is_file()) {
        return Err(format!("no such file: {path}"));
    }
    write_private(&rbo_file(&app)?, path.as_bytes())
}

#[tauri::command(async)]
fn update_check() -> Result<Option<String>, String> {
    update::check().map_err(|e| format!("{e:#}"))
}

/// Open the release page of `version` in the browser.
#[tauri::command]
fn update_open(version: String) -> Result<(), String> {
    let url = update::page(&version).map_err(|e| e.to_string())?;
    let opener = if cfg!(target_os = "macos") {
        "open"
    } else if cfg!(windows) {
        "explorer"
    } else {
        "xdg-open"
    };
    std::process::Command::new(opener)
        .arg(url)
        .spawn()
        .map(drop)
        .map_err(|e| e.to_string())
}

/// Host aliases from `~/.ssh/config`, as saved sessions for the tree.
#[tauri::command]
fn ssh_config_import() -> Result<Vec<SavedSession>, String> {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .ok_or("no home directory")?;
    let path = PathBuf::from(home).join(".ssh").join("config");
    let text = std::fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(sshconfig::to_sessions(&text))
}

/// Telnet or raw TCP to `host:port` (see tcp.rs — cleartext).
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
fn tcp_connect(
    id: String,
    host: String,
    port: u16,
    telnet: bool,
    rows: u16,
    cols: u16,
    app: tauri::AppHandle,
    state: State<AppState>,
) -> Result<(), String> {
    let host = sshargs::check_host(&host)?;
    let s = tcp::TcpSession::connect(id.clone(), host, port, telnet, cols, rows, app)
        .map_err(|e| format!("{e:#}"))?;
    state.insert(id, Arc::new(s));
    Ok(())
}

/// Send a Break on a serial session (≈300 ms).
#[tauri::command(async)]
fn serial_break(id: String, state: State<AppState>) -> Result<(), String> {
    let s = state.get(&id).ok_or("no such session")?;
    s.send_break(300).map_err(|e| e.to_string())
}

// A transfer larger than this is not something to push down a console line.
const XFER_MAX: u64 = 512 * 1024 * 1024;

/// Send a local file to the device over XMODEM / XMODEM-1K / YMODEM. The
/// device must already be waiting to receive. Progress arrives as
/// `xfer://progress {id, sent, total}`; returns the byte count on success.
#[tauri::command(async)]
fn xfer_send(
    id: String,
    path: String,
    proto: String,
    app: tauri::AppHandle,
    state: State<AppState>,
) -> Result<usize, String> {
    let proto = xmodem::Proto::parse(&proto).ok_or("unknown protocol")?;
    let s = state.get(&id).ok_or("no such session")?;
    let meta = std::fs::metadata(&path).map_err(|e| format!("{path}: {e}"))?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > XFER_MAX {
        return Err("pick a non-empty regular file (512 MB at most)".into());
    }
    let data = std::fs::read(&path).map_err(|e| format!("{path}: {e}"))?;
    let mut link = s.link().map_err(|e| e.to_string())?;
    let cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
    state
        .xfers
        .lock()
        .unwrap()
        .insert(id.clone(), cancel.clone());

    let total = data.len();
    let mut last = 0;
    let mut progress = |sent: usize| {
        if sent - last >= 16 * 1024 || sent == total {
            last = sent;
            let _ = app.emit(
                "xfer://progress",
                serde_json::json!({ "id": id, "sent": sent, "total": total }),
            );
        }
    };
    let result = xmodem::send_file(&mut *link, &path, &data, proto, &mut progress, &cancel);
    drop(link); // hand the line back to the terminal
    state.xfers.lock().unwrap().remove(&id);
    result.map(|()| total)
}

#[tauri::command]
fn xfer_cancel(id: String, state: State<AppState>) {
    if let Some(c) = state.xfers.lock().unwrap().get(&id) {
        c.store(true, Ordering::Relaxed);
    }
}

/// Type a stored secret (e.g. an enable secret) into a session, followed by
/// Enter. Operator-triggered, never automatic; the secret stays in the backend.
#[tauri::command]
fn vault_type(
    id: String,
    cred_id: String,
    state: State<AppState>,
    vault: State<Mutex<Vault>>,
) -> Result<(), String> {
    let secret = vault
        .lock()
        .unwrap()
        .get(&cred_id)
        .ok_or("no such credential (or the vault is locked)")?;
    let s = state.get(&id).ok_or("no such session")?;
    s.write(secret.as_bytes()).map_err(|e| e.to_string())?;
    s.write(b"\r").map_err(|e| e.to_string())
}

#[derive(Serialize)]
struct SealState {
    on: bool,
    /// Sealing needs the vault's keypair to exist.
    available: bool,
}

fn seal_marker(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(|e| e.to_string())?
        .join("seal-evidence"))
}

#[tauri::command]
fn evidence_seal_get(vault: State<Mutex<Vault>>) -> SealState {
    SealState {
        on: evidence::sealing(),
        available: vault.lock().unwrap().pub_path().exists(),
    }
}

/// Turn sealing of finished logs / casts / snapshots on or off (persisted).
#[tauri::command]
fn evidence_seal_set(
    on: bool,
    app: tauri::AppHandle,
    vault: State<Mutex<Vault>>,
) -> Result<(), String> {
    let marker = seal_marker(&app)?;
    if on {
        let pubk = vault.lock().unwrap().pub_path().to_path_buf();
        if !pubk.exists() {
            return Err("create the vault first — evidence is sealed to its key".into());
        }
        write_private(&marker, b"")?;
        evidence::set_seal(Some(pubk));
    } else {
        let _ = std::fs::remove_file(&marker);
        evidence::set_seal(None);
    }
    Ok(())
}

/// List captured session logs / casts (newest first) for the in-app browser.
#[tauri::command]
fn evidence_list(kind: String, app: tauri::AppHandle) -> Result<Vec<EvidenceFile>, String> {
    let dir = evidence_dir(&app, evidence_kind(&kind)?)?;
    let mut out = Vec::new();
    for entry in std::fs::read_dir(&dir)
        .map_err(|e| e.to_string())?
        .flatten()
    {
        let meta = match entry.metadata() {
            Ok(m) if m.is_file() => m,
            _ => continue,
        };
        if entry.file_name() == evidence::MANIFEST {
            continue; // the hash manifest, not a capture
        }
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);
        out.push(EvidenceFile {
            name: entry.file_name().to_string_lossy().into_owned(),
            path: entry.path().to_string_lossy().into_owned(),
            size: meta.len(),
            mtime,
        });
    }
    out.sort_by_key(|f| std::cmp::Reverse(f.mtime));
    Ok(out)
}

/// The evidence folder, and the key that signs its chain.
fn chain_paths(app: &tauri::AppHandle) -> Result<(PathBuf, PathBuf), String> {
    let logs = evidence_dir(app, "logs")?;
    let root = logs.parent().ok_or("no evidence folder")?.to_path_buf();
    let config = app.path().app_config_dir().map_err(|e| e.to_string())?;
    Ok((root, config.join("sign_key.bin")))
}

#[tauri::command(async)]
fn chain_verify(app: tauri::AppHandle) -> Result<chain::Report, String> {
    let (root, key) = chain_paths(&app)?;
    chain::verify(&root, &chain::public_key(&key)).map_err(|e| format!("{e:#}"))
}

/// Whether signing will create the key (so the passphrase is asked for twice).
#[tauri::command]
fn chain_has_key(app: tauri::AppHandle) -> Result<bool, String> {
    Ok(chain_paths(&app)?.1.exists())
}

#[tauri::command(async)]
fn chain_sign(passphrase: String, app: tauri::AppHandle) -> Result<chain::Report, String> {
    let pass = zeroize::Zeroizing::new(passphrase);
    let (root, key) = chain_paths(&app)?;
    chain::sign(&root, &key, &pass).map_err(|e| format!("{e:#}"))
}

const EVIDENCE_READ_CAP: u64 = 256 * 1024;

/// Read the tail of an evidence file (capped) for in-app viewing. `name` is
/// re-sanitised and re-joined to the evidence dir, so it can't escape it.
#[tauri::command(async)]
fn evidence_read(
    kind: String,
    name: String,
    passphrase: Option<String>,
    app: tauri::AppHandle,
    vault: State<Mutex<Vault>>,
) -> Result<String, String> {
    use std::io::{Read, Seek, SeekFrom};
    let dir = evidence_dir(&app, evidence_kind(&kind)?)?;
    let path = dir.join(sanitize(&name));
    if evidence::is_sealed(&name) {
        // Decrypted into memory only, and capped like a plaintext read.
        let key = vault.lock().unwrap().key_path().to_path_buf();
        let pass = zeroize::Zeroizing::new(passphrase.unwrap_or_default());
        let plain = evidence::unseal(&path, &key, &pass).map_err(|e| e.to_string())?;
        let cap = EVIDENCE_READ_CAP as usize;
        let (prefix, tail) = if plain.len() > cap {
            (
                format!(
                    "… (showing last {} KB of {} KB)\n\n",
                    cap / 1024,
                    plain.len() / 1024
                ),
                &plain[plain.len() - cap..],
            )
        } else {
            (String::new(), &plain[..])
        };
        return Ok(prefix + &String::from_utf8_lossy(tail));
    }
    let mut f = std::fs::File::open(&path).map_err(|e| e.to_string())?;
    let len = f.metadata().map_err(|e| e.to_string())?.len();
    let mut prefix = String::new();
    if len > EVIDENCE_READ_CAP {
        f.seek(SeekFrom::Start(len - EVIDENCE_READ_CAP))
            .map_err(|e| e.to_string())?;
        prefix = format!(
            "… (showing last {} KB of {} KB)\n\n",
            EVIDENCE_READ_CAP / 1024,
            len / 1024
        );
    }
    let mut buf = Vec::new();
    f.read_to_end(&mut buf).map_err(|e| e.to_string())?;
    Ok(prefix + &String::from_utf8_lossy(&buf))
}

/// Reveal an evidence file in Finder (macOS `open -R`). Resolved from kind+name
/// so it stays inside the evidence dir.
#[tauri::command]
fn evidence_reveal(kind: String, name: String, app: tauri::AppHandle) -> Result<(), String> {
    let dir = evidence_dir(&app, evidence_kind(&kind)?)?;
    let path = dir.join(sanitize(&name));
    if !path.exists() {
        return Err("no such file".into());
    }
    #[cfg(target_os = "macos")]
    std::process::Command::new("open")
        .arg("-R")
        .arg(&path)
        .spawn()
        .map_err(|e| e.to_string())?;
    // Windows Explorer selects the file; xdg-open has no "reveal", so open the
    // containing directory in the Linux file manager instead.
    #[cfg(target_os = "windows")]
    std::process::Command::new("explorer")
        .arg("/select,")
        .arg(&path)
        .spawn()
        .map_err(|e| e.to_string())?;
    #[cfg(all(unix, not(target_os = "macos")))]
    if let Some(parent) = path.parent() {
        std::process::Command::new("xdg-open")
            .arg(parent)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Open a forward. Rides the tab's own connection when it has a live control
/// socket; otherwise a separate headless `ssh -N`.
#[tauri::command(async)]
fn tunnel_open(
    req: TunnelReq,
    state: State<AppState>,
    tunnels: State<Tunnels>,
) -> Result<TunnelInfo, String> {
    let ctl = state.ctl_of(req.via.as_deref());
    tunnels.open(&ssh_path(), &req, ctl, &stamp())
}

/// List live tunnels, dropping any whose connection has gone.
#[tauri::command(async)]
fn tunnel_list(tunnels: State<Tunnels>) -> Vec<TunnelInfo> {
    tunnels.list()
}

#[tauri::command(async)]
fn tunnel_close(id: String, tunnels: State<Tunnels>) {
    tunnels.close(&id);
}

/// Connection parameters for the SFTP panel. `via` is the tab it was opened
/// from, whose authenticated connection it rides when possible.
#[derive(serde::Deserialize)]
struct SftpReq {
    host: String,
    port: Option<u16>,
    user: Option<String>,
    legacy: bool,
    jump: Option<String>,
    via: Option<String>,
}

fn with_sftp<T>(
    req: &SftpReq,
    state: &State<AppState>,
    f: impl FnOnce(&sftp::Conn) -> anyhow::Result<T>,
) -> Result<T, String> {
    let ctl = state.ctl_of(req.via.as_deref());
    let conn = sftp::Conn {
        target: Target {
            host: &req.host,
            user: req.user.as_deref(),
            port: req.port,
            legacy: req.legacy,
            jump: req.jump.as_deref(),
        },
        ctl: ctl.as_deref(),
    };
    f(&conn).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn sftp_list(
    req: SftpReq,
    path: String,
    state: State<AppState>,
) -> Result<Vec<sftp::Entry>, String> {
    with_sftp(&req, &state, |c| sftp::list(c, &path))
}

#[tauri::command(async)]
fn sftp_get(
    req: SftpReq,
    remote: String,
    local: String,
    state: State<AppState>,
) -> Result<(), String> {
    with_sftp(&req, &state, |c| sftp::get(c, &remote, &local))
}

#[tauri::command(async)]
fn sftp_put(
    req: SftpReq,
    local: String,
    remote: String,
    state: State<AppState>,
) -> Result<(), String> {
    with_sftp(&req, &state, |c| sftp::put(c, &local, &remote))
}

#[derive(Serialize)]
struct VaultStatus {
    exists: bool,
    unlocked: bool,
    count: usize,
}

#[tauri::command]
fn vault_status(vault: State<Mutex<Vault>>) -> VaultStatus {
    let v = vault.lock().unwrap();
    VaultStatus {
        exists: v.exists(),
        unlocked: v.is_unlocked(),
        count: v.count(),
    }
}

#[tauri::command(async)]
fn vault_init(passphrase: String, vault: State<Mutex<Vault>>) -> Result<(), String> {
    vault
        .lock()
        .unwrap()
        .init(&passphrase)
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn vault_unlock(passphrase: String, vault: State<Mutex<Vault>>) -> Result<(), String> {
    vault
        .lock()
        .unwrap()
        .unlock(&passphrase)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn vault_lock(vault: State<Mutex<Vault>>) {
    vault.lock().unwrap().lock();
}

#[tauri::command]
fn vault_ids(vault: State<Mutex<Vault>>) -> Vec<String> {
    vault.lock().unwrap().ids()
}

#[tauri::command(async)]
fn vault_set(id: String, secret: String, vault: State<Mutex<Vault>>) -> Result<(), String> {
    vault
        .lock()
        .unwrap()
        .set(id, secret)
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn vault_delete(id: String, vault: State<Mutex<Vault>>) -> Result<(), String> {
    vault.lock().unwrap().delete(&id).map_err(|e| e.to_string())
}

fn main() {
    tauri::Builder::default()
        .manage(Tunnels::default())
        .setup(|app| {
            // Everything under here — vault, sessions, logs, the control
            // socket — is the operator's alone.
            let dir = app.path().app_config_dir()?;
            std::fs::create_dir_all(&dir).ok();
            evidence::private_dir(&dir);

            // The vault's file paths live in the app config dir, only known at
            // runtime — so it's managed here rather than at build time.
            let vault = Vault::new(dir.clone());
            if dir.join("seal-evidence").exists() && vault.pub_path().exists() {
                evidence::set_seal(Some(vault.pub_path().to_path_buf()));
            }
            app.manage(Mutex::new(vault));

            // A chosen evidence directory that is missing (an unmounted disk)
            // is not recreated: captures fall back to the config dir and
            // `evidence_dir_get` shows the mismatch.
            if let Ok(chosen) = std::fs::read_to_string(dir.join("evidence-dir")) {
                if let Ok(root) = evidence::check_root(&chosen) {
                    evidence::set_root(Some(root));
                }
            }

            let logs = dir.join("logs");
            std::fs::create_dir_all(&logs).ok();
            evidence::private_dir(&logs);
            let state = AppState {
                sessions: Arc::new(Mutex::new(HashMap::new())),
                agent: Arc::new(Agent {
                    audit: Some(logs.join("agent-audit.jsonl")),
                    ..Agent::default()
                }),
                ctl: Mutex::new(HashMap::new()),
                seq: AtomicU64::new(0),
                xfers: Mutex::new(HashMap::new()),
                confirms: Arc::new(Mutex::new(HashMap::new())),
            };

            // Control socket so the Claude Code MCP bridge can drive sessions
            // (inert until agent access is switched on in the window). A send
            // to a prod tab is put to the operator and waits for the answer.
            let sock = std::env::var("FERRULE_SOCK")
                .map(PathBuf::from)
                .unwrap_or_else(|_| dir.join("control.sock"));
            let (handle, confirms, next) = (
                app.handle().clone(),
                state.confirms.clone(),
                AtomicU64::new(1),
            );
            let confirm = move |id: &str, label: &str, data: &str| {
                let req = next.fetch_add(1, Ordering::Relaxed);
                let (tx, rx) = sync_channel(1);
                confirms.lock().unwrap().insert(req, tx);
                let _ = handle.emit(
                    "agent://confirm",
                    serde_json::json!({ "req": req, "id": id, "label": label, "data": data }),
                );
                let allow = rx.recv_timeout(Duration::from_secs(60)).unwrap_or(false);
                confirms.lock().unwrap().remove(&req);
                allow
            };
            control::start(
                sock,
                state.sessions.clone(),
                state.agent.clone(),
                Arc::new(confirm),
            );
            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            pty_spawn,
            ssh_connect,
            list_serial_ports,
            serial_connect,
            pty_write,
            pty_ack,
            pty_resize,
            session_close,
            session_meta,
            agent_state,
            agent_set,
            agent_confirm,
            log_start,
            log_stop,
            cast_start,
            cast_stop,
            sessions_load,
            sessions_save,
            snippets_load,
            snippets_save,
            blob_load,
            blob_save,
            evidence_list,
            evidence_read,
            evidence_reveal,
            chain_verify,
            chain_has_key,
            chain_sign,
            snapshot_save,
            evidence_seal_get,
            evidence_seal_set,
            tunnel_open,
            tunnel_list,
            tunnel_close,
            sftp_list,
            sftp_get,
            sftp_put,
            netssh_up,
            netssh_sessions,
            netssh_run,
            copilot_ask,
            vault_status,
            vault_init,
            vault_unlock,
            vault_lock,
            vault_ids,
            vault_set,
            vault_delete,
            vault_type,
            tcp_connect,
            serial_break,
            xfer_send,
            xfer_cancel,
            ssh_config_import,
            evidence_dir_get,
            evidence_dir_set,
            backup_fleet,
            backup_run,
            backup_locate,
            update_check,
            update_open
        ])
        .run(tauri::generate_context!())
        .expect("error while running ferrule");
}

#[cfg(test)]
mod tests {
    use super::{evidence_kind, sanitize, valid_blob_key};

    #[test]
    fn sanitize_keeps_safe_chars_only() {
        assert_eq!(sanitize("admin@10.0.0.1:22"), "admin_10.0.0.1_22");
        assert_eq!(sanitize("a/b c"), "a_b_c");
        assert_eq!(sanitize("keep-._OK"), "keep-._OK");
        assert_eq!(sanitize(""), "session");
    }

    #[test]
    fn evidence_kind_allowlists() {
        assert!(evidence_kind("logs").is_ok());
        assert!(evidence_kind("casts").is_ok());
        assert!(evidence_kind("../../etc").is_err());
        assert!(evidence_kind("").is_err());
    }

    // blob_path's key validation: lowercase + underscore only, so a key can
    // never traverse out of the config dir.
    #[test]
    fn blob_key_rejects_traversal() {
        let ok = valid_blob_key;
        assert!(ok("workspace"));
        assert!(ok("macros"));
        assert!(!ok("../evil"));
        assert!(!ok("a/b"));
        assert!(!ok("UPPER"));
        assert!(!ok(""));
    }
}
