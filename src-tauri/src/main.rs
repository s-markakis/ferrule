// Prevents an extra console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod pty;
mod serial;
mod sessions;
mod transport;

use portable_pty::CommandBuilder;
use pty::PtySession;
use serial::SerialSession;
use sessions::SavedSession;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{Manager, State};
use transport::Transport;

/// Live sessions, keyed by the tab id the frontend assigns. Removing an entry
/// drops its `Transport`, whose `Drop` tears down the reader/child.
struct AppState {
    sessions: Mutex<HashMap<String, Box<dyn Transport>>>,
}

/// Legacy SSH algorithm opt-ins for old network gear (old Cisco IOS, old
/// RouterOS) that only offer SHA-1 kex, ssh-rsa host keys, and CBC ciphers.
/// Appended with `+` so they extend — not replace — OpenSSH's modern defaults,
/// and only when the session's `legacy` flag is set.
///
/// NB: `ssh-dss` is deliberately absent. OpenSSH 10.x dropped it entirely, and
/// a single unknown token makes the whole option fatal (`Bad key types`), which
/// would break *every* legacy connect. Any DSA-only host needs an old `ssh`.
const LEGACY_SSH_OPTS: &[&str] = &[
    "KexAlgorithms=+diffie-hellman-group14-sha1,diffie-hellman-group1-sha1,diffie-hellman-group-exchange-sha1",
    "HostKeyAlgorithms=+ssh-rsa",
    "PubkeyAcceptedAlgorithms=+ssh-rsa",
    "Ciphers=+aes256-cbc,aes128-cbc,3des-cbc",
    "MACs=+hmac-sha1",
];

fn local_shell_cmd() -> CommandBuilder {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let mut cmd = CommandBuilder::new(shell);
    if let Ok(home) = std::env::var("HOME") {
        cmd.cwd(home);
    }
    cmd
}

fn ssh_path() -> String {
    for p in ["/usr/bin/ssh", "/opt/homebrew/bin/ssh", "/usr/local/bin/ssh"] {
        if std::path::Path::new(p).exists() {
            return p.into();
        }
    }
    "ssh".into()
}

fn insert(state: &State<AppState>, id: String, s: Box<dyn Transport>) {
    state.sessions.lock().unwrap().insert(id, s);
}

#[tauri::command]
fn pty_spawn(id: String, rows: u16, cols: u16, app: tauri::AppHandle, state: State<AppState>) -> Result<(), String> {
    let s = PtySession::spawn(id.clone(), local_shell_cmd(), rows, cols, app).map_err(|e| e.to_string())?;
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
    rows: u16,
    cols: u16,
    app: tauri::AppHandle,
    state: State<AppState>,
) -> Result<(), String> {
    let host = host.trim().to_string();
    if host.is_empty() {
        return Err("host is required".into());
    }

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
    // ssh handles its own host-key prompt and auth interactively in the PTY.
    let target = match user {
        Some(u) if !u.trim().is_empty() => format!("{}@{}", u.trim(), host),
        _ => host,
    };
    cmd.arg(target);

    let s = PtySession::spawn(id.clone(), cmd, rows, cols, app).map_err(|e| e.to_string())?;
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
    // Dropping the removed Transport tears down its reader/child.
    state.sessions.lock().unwrap().remove(&id);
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

fn main() {
    tauri::Builder::default()
        .manage(AppState {
            sessions: Mutex::new(HashMap::new()),
        })
        .invoke_handler(tauri::generate_handler![
            pty_spawn,
            ssh_connect,
            list_serial_ports,
            serial_connect,
            pty_write,
            pty_resize,
            session_close,
            sessions_load,
            sessions_save
        ])
        .run(tauri::generate_context!())
        .expect("error while running ferrule");
}
