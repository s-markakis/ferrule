//! The one thing the frontend talks to: a byte sink it can write to and resize.
//!
//! Output always flows the other way, as `pty://data` events tagged with the
//! session id, regardless of what's behind the session — a local shell, an
//! `ssh` subprocess, or a serial port. This is the seam that lets the UI treat
//! every transport, and now every tab, the same way.

use anyhow::Result;
use serde::Serialize;
use std::collections::VecDeque;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::{AppHandle, Emitter};

pub trait Transport: Send {
    fn write(&self, bytes: &[u8]) -> Result<()>;
    /// Propagate a terminal size change. Meaningless for serial (no-op there).
    fn resize(&self, rows: u16, cols: u16) -> Result<()>;
    /// Start (Some path) or stop (None) teeing this session's raw output to a
    /// file. The log captures the wire bytes, ANSI and all.
    fn set_log(&self, path: Option<&str>) -> Result<()>;
    /// Start (Some path) or stop (None) an asciinema cast recording.
    fn set_cast(&self, path: Option<&str>, cols: u16, rows: u16) -> Result<()>;
    /// A snapshot of the recent output ring — what the control socket (and thus
    /// Claude Code) reads back from a session.
    fn recent(&self) -> Vec<u8>;
}

/// A bounded ring of recent output bytes, shared with the reader thread so the
/// control socket can read a session back without the frontend.
pub type RingSink = Arc<Mutex<VecDeque<u8>>>;

const RING_CAP: usize = 64 * 1024;

pub fn new_ring_sink() -> RingSink {
    Arc::new(Mutex::new(VecDeque::new()))
}

pub fn push_ring(sink: &RingSink, chunk: &[u8]) {
    if let Ok(mut r) = sink.lock() {
        r.extend(chunk.iter().copied());
        let over = r.len().saturating_sub(RING_CAP);
        if over > 0 {
            r.drain(0..over);
        }
    }
}

pub fn ring_snapshot(sink: &RingSink) -> Vec<u8> {
    sink.lock().map(|r| r.iter().copied().collect()).unwrap_or_default()
}

/// A session's optional log file, shared between the session and its reader
/// thread so logging can be toggled while the thread is running.
pub type LogSink = Arc<Mutex<Option<File>>>;

pub fn new_log_sink() -> LogSink {
    Arc::new(Mutex::new(None))
}

/// Append a chunk to the log if one is open. Flushes each write so the log
/// survives a crash and stays current for `tail -f`.
pub fn write_log(sink: &LogSink, chunk: &[u8]) {
    if let Ok(mut g) = sink.lock() {
        if let Some(f) = g.as_mut() {
            let _ = f.write_all(chunk);
            let _ = f.flush();
        }
    }
}

pub fn open_log(sink: &LogSink, path: Option<&str>) -> Result<()> {
    let mut g = sink.lock().unwrap();
    *g = match path {
        Some(p) => Some(OpenOptions::new().create(true).append(true).open(p)?),
        None => None, // dropping the File closes it
    };
    Ok(())
}

/// asciinema cast v2 recording — a replayable transcript with timing, for
/// engagement evidence. The header plus one `[t,"o",data]` event per chunk.
pub struct CastWriter {
    file: File,
    start: Instant,
}

pub type CastSink = Arc<Mutex<Option<CastWriter>>>;

pub fn new_cast_sink() -> CastSink {
    Arc::new(Mutex::new(None))
}

pub fn write_cast(sink: &CastSink, chunk: &[u8]) {
    if let Ok(mut g) = sink.lock() {
        if let Some(w) = g.as_mut() {
            let t = w.start.elapsed().as_secs_f64();
            // Lossy is fine: a chunk may split a UTF-8 sequence, and the cast
            // format carries text, not raw bytes.
            let text = String::from_utf8_lossy(chunk);
            if let Ok(line) = serde_json::to_string(&(t, "o", text.as_ref())) {
                let _ = writeln!(w.file, "{line}");
                let _ = w.file.flush();
            }
        }
    }
}

pub fn open_cast(sink: &CastSink, path: Option<&str>, cols: u16, rows: u16) -> Result<()> {
    let mut g = sink.lock().unwrap();
    *g = match path {
        Some(p) => {
            let mut file = OpenOptions::new().create(true).write(true).truncate(true).open(p)?;
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let header = serde_json::json!({
                "version": 2, "width": cols, "height": rows,
                "timestamp": ts, "env": { "TERM": "xterm-256color" }
            });
            writeln!(file, "{header}")?;
            file.flush()?;
            Some(CastWriter { file, start: Instant::now() })
        }
        None => None,
    };
    Ok(())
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
