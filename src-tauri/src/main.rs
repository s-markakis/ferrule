// Prevents an extra console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod control;
mod copilot;
mod netssh;
mod pty;
mod serial;
mod sessions;
mod sftp;
mod snippets;
mod transport;
mod tunnels;
mod vault;

use portable_pty::CommandBuilder;
use pty::PtySession;
use serde::Serialize;
use serial::SerialSession;
use sessions::SavedSession;
use snippets::Snippet;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{Manager, State};
use copilot::copilot_ask;
use netssh::{netssh_run, netssh_sessions, netssh_up};
use transport::Transport;
use tunnels::{Tunnel, TunnelInfo, Tunnels};
use vault::Vault;

/// Live sessions, keyed by the tab id the frontend assigns. Removing an entry
/// drops its `Transport`, whose `Drop` tears down the reader/child.
struct AppState {
    // Arc so the control-socket listener thread can share them with the
    // Tauri command handlers.
    sessions: Arc<Mutex<HashMap<String, Box<dyn Transport>>>>,
    meta: Arc<Mutex<HashMap<String, String>>>, // id -> human label, for the control socket
}

/// Legacy SSH algorithm opt-ins for old network gear (old Cisco IOS, old
/// RouterOS) that only offer SHA-1 kex, ssh-rsa host keys, and CBC ciphers.
/// Appended with `+` so they extend — not replace — OpenSSH's modern defaults,
/// and only when the session's `legacy` flag is set.
///
/// NB: `ssh-dss` is deliberately absent. OpenSSH 10.x dropped it entirely, and
/// a single unknown token makes the whole option fatal (`Bad key types`), which
/// would break *every* legacy connect. Any DSA-only host needs an old `ssh`.
pub const LEGACY_SSH_OPTS: &[&str] = &[
    "KexAlgorithms=+diffie-hellman-group14-sha1,diffie-hellman-group1-sha1,diffie-hellman-group-exchange-sha1",
    "HostKeyAlgorithms=+ssh-rsa",
    "PubkeyAcceptedAlgorithms=+ssh-rsa",
    "Ciphers=+aes256-cbc,aes128-cbc,3des-cbc",
    "MACs=+hmac-sha1",
];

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
        for p in ["/usr/bin/ssh", "/opt/homebrew/bin/ssh", "/usr/local/bin/ssh"] {
            if std::path::Path::new(p).exists() {
                return p.into();
            }
        }
        "ssh".into()
    }
}

fn insert(state: &State<AppState>, id: String, s: Box<dyn Transport>) {
    state.sessions.lock().unwrap().insert(id, s);
}

#[tauri::command]
fn pty_spawn(id: String, rows: u16, cols: u16, app: tauri::AppHandle, state: State<AppState>) -> Result<(), String> {
    let s = PtySession::spawn(id.clone(), local_shell_cmd(), rows, cols, app, None).map_err(|e| e.to_string())?;
    insert(&state, id, Box::new(s));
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
    let host = host.trim().to_string();
    if host.is_empty() {
        return Err("host is required".into());
    }

    // A stored password for this target is injected at the prompt (see pty.rs).
    // Never leaves the backend; the frontend only ever gets to *set* it.
    let secret = cred_id
        .as_deref()
        .and_then(|cid| vault.lock().unwrap().get(cid));

    let mut cmd = CommandBuilder::new(ssh_path());
    if let Some(p) = port {
        if p != 22 {
            cmd.arg("-p");
            cmd.arg(p.to_string());
        }
    }
    if legacy {
        for opt in LEGACY_SSH_OPTS {
            cmd.arg("-o");
            cmd.arg(opt);
        }
    }
    // Keepalive: probe every 30s, give up after 3 misses (~90s). Surfaces a
    // dead link as a clean exit (→ reconnect ⟳ / auto-reconnect) instead of a
    // tab wedged on a silently-dropped TCP session.
    for opt in ["ServerAliveInterval=30", "ServerAliveCountMax=3"] {
        cmd.arg("-o");
        cmd.arg(opt);
    }
    // Bastion / jump host: let ssh build the ProxyJump chain. One or more
    // comma-separated hops (user@host[:port]).
    if let Some(j) = jump.as_deref().map(str::trim).filter(|j| !j.is_empty()) {
        cmd.arg("-J");
        cmd.arg(j);
    }
    // ssh handles its own host-key prompt and auth interactively in the PTY.
    let target = match user {
        Some(u) if !u.trim().is_empty() => format!("{}@{}", u.trim(), host),
        _ => host,
    };
    cmd.arg(target);

    let s = PtySession::spawn(id.clone(), cmd, rows, cols, app, secret).map_err(|e| e.to_string())?;
    insert(&state, id, Box::new(s));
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
    insert(&state, id, Box::new(s));
    Ok(())
}

#[tauri::command]
fn pty_write(id: String, data: String, state: State<AppState>) -> Result<(), String> {
    if let Some(s) = state.sessions.lock().unwrap().get(&id) {
        s.write(data.as_bytes()).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn pty_resize(id: String, rows: u16, cols: u16, state: State<AppState>) -> Result<(), String> {
    if let Some(s) = state.sessions.lock().unwrap().get(&id) {
        s.resize(rows, cols).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn session_close(id: String, state: State<AppState>) {
    // Dropping the removed Transport tears down its reader/child (and its log).
    state.sessions.lock().unwrap().remove(&id);
    state.meta.lock().unwrap().remove(&id);
}

/// Register a human label for a session (shown over the control socket).
#[tauri::command]
fn session_meta(id: String, label: String, state: State<AppState>) {
    state.meta.lock().unwrap().insert(id, label);
}

fn sanitize(name: &str) -> String {
    let s: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') { c } else { '_' })
        .collect();
    if s.is_empty() { "session".into() } else { s }
}

/// Start teeing the session's raw output to a file under the app's logs dir
/// (0700). Returns the log path. Logs can hold sensitive output, so they live
/// outside the repo and synced locations by default.
#[tauri::command]
fn log_start(id: String, name: String, app: tauri::AppHandle, state: State<AppState>) -> Result<String, String> {
    let path = evidence_dir(&app, "logs")?.join(format!("{}-{}.log", sanitize(&name), stamp()));
    let path_str = path.to_string_lossy().into_owned();
    let sessions = state.sessions.lock().unwrap();
    let s = sessions.get(&id).ok_or("no such session")?;
    s.set_log(Some(&path_str)).map_err(|e| e.to_string())?;
    Ok(path_str)
}

#[tauri::command]
fn log_stop(id: String, state: State<AppState>) -> Result<(), String> {
    if let Some(s) = state.sessions.lock().unwrap().get(&id) {
        s.set_log(None).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn evidence_dir(app: &tauri::AppHandle, sub: &str) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?.join(sub);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    Ok(dir)
}

fn stamp() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Start an asciinema cast recording of the session (replayable evidence).
#[tauri::command]
fn cast_start(id: String, name: String, cols: u16, rows: u16, app: tauri::AppHandle, state: State<AppState>) -> Result<String, String> {
    let path = evidence_dir(&app, "casts")?.join(format!("{}-{}.cast", sanitize(&name), stamp()));
    let path_str = path.to_string_lossy().into_owned();
    let sessions = state.sessions.lock().unwrap();
    let s = sessions.get(&id).ok_or("no such session")?;
    s.set_cast(Some(&path_str), cols, rows).map_err(|e| e.to_string())?;
    Ok(path_str)
}

#[tauri::command]
fn cast_stop(id: String, state: State<AppState>) -> Result<(), String> {
    if let Some(s) = state.sessions.lock().unwrap().get(&id) {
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
    Ok(app.path().app_config_dir().map_err(|e| e.to_string())?.join("snippets.toml"))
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
fn blob_path(app: &tauri::AppHandle, key: &str) -> Result<PathBuf, String> {
    if key.is_empty() || !key.bytes().all(|b| b.is_ascii_lowercase() || b == b'_') {
        return Err("invalid key".into());
    }
    Ok(app.path().app_config_dir().map_err(|e| e.to_string())?.join(format!("{key}.json")))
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
    std::fs::write(&path, data).map_err(|e| e.to_string())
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
#[tauri::command]
fn snapshot_save(host: String, text: String, app: tauri::AppHandle) -> Result<String, String> {
    let path = evidence_dir(&app, "configs")?.join(format!("{}-{}.txt", sanitize(&host), stamp()));
    std::fs::write(&path, text).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

/// List captured session logs / casts (newest first) for the in-app browser.
#[tauri::command]
fn evidence_list(kind: String, app: tauri::AppHandle) -> Result<Vec<EvidenceFile>, String> {
    let dir = evidence_dir(&app, evidence_kind(&kind)?)?;
    let mut out = Vec::new();
    for entry in std::fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten() {
        let meta = match entry.metadata() {
            Ok(m) if m.is_file() => m,
            _ => continue,
        };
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
    out.sort_by(|a, b| b.mtime.cmp(&a.mtime));
    Ok(out)
}

const EVIDENCE_READ_CAP: u64 = 256 * 1024;

/// Read the tail of an evidence file (capped) for in-app viewing. `name` is
/// re-sanitised and re-joined to the evidence dir, so it can't escape it.
#[tauri::command]
fn evidence_read(kind: String, name: String, app: tauri::AppHandle) -> Result<String, String> {
    use std::io::{Read, Seek, SeekFrom};
    let dir = evidence_dir(&app, evidence_kind(&kind)?)?;
    let path = dir.join(sanitize(&name));
    let mut f = std::fs::File::open(&path).map_err(|e| e.to_string())?;
    let len = f.metadata().map_err(|e| e.to_string())?.len();
    let mut prefix = String::new();
    if len > EVIDENCE_READ_CAP {
        f.seek(SeekFrom::Start(len - EVIDENCE_READ_CAP)).map_err(|e| e.to_string())?;
        prefix = format!("… (showing last {} KB of {} KB)\n\n", EVIDENCE_READ_CAP / 1024, len / 1024);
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

#[derive(serde::Deserialize)]
struct TunnelReq {
    kind: String,       // "local" | "remote" | "dynamic"
    bind: String,       // local: "127.0.0.1:8080"; dynamic: the SOCKS bind
    dest: Option<String>, // local/remote: "10.0.0.1:80"
    host: String,
    user: Option<String>,
    port: Option<u16>,
    legacy: bool,
    jump: Option<String>,
}

/// Open a tracked `ssh -N` forward. Headless (BatchMode) so it uses key/agent
/// auth and fails fast instead of hanging on a password prompt with no tty.
#[tauri::command]
fn tunnel_open(req: TunnelReq, tunnels: State<Tunnels>) -> Result<TunnelInfo, String> {
    let host = req.host.trim();
    if host.is_empty() {
        return Err("host is required".into());
    }
    let bind = req.bind.trim();
    if bind.is_empty() {
        return Err("bind address/port is required".into());
    }
    // The -L/-R/-D argument, also shown in the UI.
    let (flag, spec) = match req.kind.as_str() {
        "dynamic" => ("-D", bind.to_string()),
        "local" | "remote" => {
            let dest = req.dest.as_deref().map(str::trim).unwrap_or("");
            if dest.is_empty() {
                return Err("destination host:port is required".into());
            }
            (if req.kind == "local" { "-L" } else { "-R" }, format!("{bind}:{dest}"))
        }
        _ => return Err("unknown tunnel kind".into()),
    };

    let mut cmd = std::process::Command::new(ssh_path());
    cmd.arg("-N") // no remote command, just the forward
        .arg("-o").arg("BatchMode=yes")
        .arg("-o").arg("ExitOnForwardFailure=yes")
        .arg("-o").arg("ServerAliveInterval=30");
    if req.legacy {
        for opt in LEGACY_SSH_OPTS {
            cmd.arg("-o").arg(opt);
        }
    }
    if let Some(j) = req.jump.as_deref().map(str::trim).filter(|j| !j.is_empty()) {
        cmd.arg("-J").arg(j);
    }
    if let Some(p) = req.port {
        if p != 22 {
            cmd.arg("-p").arg(p.to_string());
        }
    }
    cmd.arg(flag).arg(&spec);
    let target = match req.user.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
        Some(u) => format!("{u}@{host}"),
        None => host.to_string(),
    };
    cmd.arg(&target);

    let child = cmd.spawn().map_err(|e| e.to_string())?;
    let id = format!("tnl-{}-{}", stamp(), child.id());
    let info = TunnelInfo { id: id.clone(), kind: req.kind, spec, target };
    tunnels.0.lock().unwrap().insert(id, Tunnel { child, info: info.clone() });
    Ok(info)
}

/// List live tunnels, reaping any whose `ssh` has exited (e.g. a failed forward
/// with ExitOnForwardFailure).
#[tauri::command]
fn tunnel_list(tunnels: State<Tunnels>) -> Vec<TunnelInfo> {
    let mut map = tunnels.0.lock().unwrap();
    map.retain(|_, t| !matches!(t.child.try_wait(), Ok(Some(_))));
    let mut out: Vec<TunnelInfo> = map.values().map(|t| t.info.clone()).collect();
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

#[tauri::command]
fn tunnel_close(id: String, tunnels: State<Tunnels>) {
    tunnels.0.lock().unwrap().remove(&id); // Drop kills the child
}

#[tauri::command]
fn sftp_list(
    host: String,
    port: Option<u16>,
    user: Option<String>,
    legacy: bool,
    path: String,
) -> Result<Vec<sftp::Entry>, String> {
    sftp::list(&host, port, user.as_deref(), legacy, &path).map_err(|e| e.to_string())
}

#[tauri::command]
fn sftp_get(
    host: String,
    port: Option<u16>,
    user: Option<String>,
    legacy: bool,
    remote: String,
    local: String,
) -> Result<(), String> {
    sftp::get(&host, port, user.as_deref(), legacy, &remote, &local).map_err(|e| e.to_string())
}

#[tauri::command]
fn sftp_put(
    host: String,
    port: Option<u16>,
    user: Option<String>,
    legacy: bool,
    local: String,
    remote: String,
) -> Result<(), String> {
    sftp::put(&host, port, user.as_deref(), legacy, &local, &remote).map_err(|e| e.to_string())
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

#[tauri::command]
fn vault_init(passphrase: String, vault: State<Mutex<Vault>>) -> Result<(), String> {
    vault.lock().unwrap().init(&passphrase).map_err(|e| e.to_string())
}

#[tauri::command]
fn vault_unlock(passphrase: String, vault: State<Mutex<Vault>>) -> Result<(), String> {
    vault.lock().unwrap().unlock(&passphrase).map_err(|e| e.to_string())
}

#[tauri::command]
fn vault_lock(vault: State<Mutex<Vault>>) {
    vault.lock().unwrap().lock();
}

#[tauri::command]
fn vault_ids(vault: State<Mutex<Vault>>) -> Vec<String> {
    vault.lock().unwrap().ids()
}

#[tauri::command]
fn vault_set(id: String, secret: String, vault: State<Mutex<Vault>>) -> Result<(), String> {
    vault.lock().unwrap().set(id, secret).map_err(|e| e.to_string())
}

#[tauri::command]
fn vault_delete(id: String, vault: State<Mutex<Vault>>) -> Result<(), String> {
    vault.lock().unwrap().delete(&id).map_err(|e| e.to_string())
}

fn main() {
    tauri::Builder::default()
        .manage(AppState {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            meta: Arc::new(Mutex::new(HashMap::new())),
        })
        .manage(Tunnels::default())
        .setup(|app| {
            // The vault's file paths live in the app config dir, only known at
            // runtime — so it's managed here rather than at build time.
            let dir = app.path().app_config_dir()?;
            std::fs::create_dir_all(&dir).ok();
            app.manage(Mutex::new(Vault::new(dir.clone())));

            // Control socket so the Claude Code MCP bridge can drive sessions.
            let st = app.state::<AppState>();
            let sock = std::env::var("FERRULE_SOCK")
                .map(PathBuf::from)
                .unwrap_or_else(|_| dir.join("control.sock"));
            control::start(sock, st.sessions.clone(), st.meta.clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            pty_spawn,
            ssh_connect,
            list_serial_ports,
            serial_connect,
            pty_write,
            pty_resize,
            session_close,
            session_meta,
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
            snapshot_save,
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
            vault_delete
        ])
        .run(tauri::generate_context!())
        .expect("error while running ferrule");
}

#[cfg(test)]
mod tests {
    use super::{evidence_kind, sanitize};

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
        let ok = |k: &str| k.bytes().all(|b| b.is_ascii_lowercase() || b == b'_') && !k.is_empty();
        assert!(ok("workspace"));
        assert!(ok("macros"));
        assert!(!ok("../evil"));
        assert!(!ok("a/b"));
        assert!(!ok("UPPER"));
        assert!(!ok(""));
    }
}
