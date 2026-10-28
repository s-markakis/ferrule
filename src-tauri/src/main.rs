// Prevents an extra console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod pty;

use pty::PtySession;
use std::sync::Mutex;
use tauri::State;

/// Step 1 holds a single session for the one window. The tabbed session
/// manager (roadmap step 4) will replace this with a keyed map.
struct AppState {
    session: Mutex<Option<PtySession>>,
}

#[tauri::command]
fn pty_spawn(rows: u16, cols: u16, app: tauri::AppHandle, state: State<AppState>) -> Result<(), String> {
    let session = PtySession::spawn(rows, cols, app).map_err(|e| e.to_string())?;
    *state.session.lock().unwrap() = Some(session);
    Ok(())
}

#[tauri::command]
fn pty_write(data: String, state: State<AppState>) -> Result<(), String> {
    if let Some(s) = state.session.lock().unwrap().as_ref() {
        s.write(data.as_bytes()).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn pty_resize(rows: u16, cols: u16, state: State<AppState>) -> Result<(), String> {
    if let Some(s) = state.session.lock().unwrap().as_ref() {
        s.resize(rows, cols).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .manage(AppState {
            session: Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![pty_spawn, pty_write, pty_resize])
        .run(tauri::generate_context!())
        .expect("error while running ferrule");
}
