//! The one thing the frontend talks to: a byte sink it can write to and resize.
//!
//! Output always flows the other way, as `pty://data` events tagged with the
//! session id, regardless of what's behind the session — a local shell, an
//! `ssh` subprocess, or a serial port. This is the seam that lets the UI treat
//! every transport, and now every tab, the same way.

use anyhow::Result;
use serde::Serialize;
use tauri::{AppHandle, Emitter};

pub trait Transport: Send {
    fn write(&self, bytes: &[u8]) -> Result<()>;
    /// Propagate a terminal size change. Meaningless for serial (no-op there).
    fn resize(&self, rows: u16, cols: u16) -> Result<()>;
}

#[derive(Clone, Serialize)]
struct Output {
    id: String,
    data: Vec<u8>,
}

#[derive(Clone, Serialize)]
struct Closed {
    id: String,
}

/// Push a chunk of transport output to the tab that owns `id`.
pub fn emit_data(app: &AppHandle, id: &str, data: Vec<u8>) {
    let _ = app.emit(
        "pty://data",
        Output {
            id: id.to_string(),
            data,
        },
    );
}

/// Tell the frontend the session behind `id` has ended (EOF or hard error).
pub fn emit_closed(app: &AppHandle, id: &str) {
    let _ = app.emit("pty://exit", Closed { id: id.to_string() });
}
