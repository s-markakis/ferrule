//! A command running under a PTY — the one transport primitive ferrule needs.
//!
//! Step 1 ran a local shell here; step 2 runs the system `ssh` binary through
//! the exact same path, which is why ferrule speaks every algorithm the user's
//! OpenSSH speaks (legacy kex/ciphers included) for free. Output is pumped to
//! the webview as `pty://data` events; input and resize come back in through
//! Tauri commands.

use crate::transport::{
    emit_closed, emit_data, new_cast_sink, new_log_sink, new_ring_sink, open_cast, open_log,
    push_ring, ring_snapshot, write_cast, write_log, CastSink, LogSink, RingSink, Transport,
};
use anyhow::Result;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use std::thread;
use tauri::AppHandle;

type SharedWriter = Arc<Mutex<Box<dyn Write + Send>>>;

pub struct PtySession {
    master: Box<dyn MasterPty + Send>,
    writer: SharedWriter,
    child: Mutex<Box<dyn Child + Send + Sync>>,
    log: LogSink,
    cast: CastSink,
    ring: RingSink,
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

impl PtySession {
    /// Run `cmd` under a fresh PTY and pump its output to the tab `id`.
    ///
    /// If `secret` is set (a vault password for an SSH session), the reader
    /// watches for the first password/passphrase prompt and types it into the
    /// PTY, then disarms. The secret is only ever *written* in — it never goes
    /// into a `pty://data` event, and ssh's prompt has echo off, so it stays
    /// off the screen.
    pub fn spawn(
        id: String,
        mut cmd: CommandBuilder,
        rows: u16,
        cols: u16,
        app: AppHandle,
        secret: Option<String>,
    ) -> Result<Self> {
        cmd.env("TERM", "xterm-256color");

        let pty_system = native_pty_system();
        let pair = pty_system.openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })?;

        let child = pair.slave.spawn_command(cmd)?;
        // Drop the slave handle so the reader sees EOF once the child exits.
        drop(pair.slave);

        let mut reader = pair.master.try_clone_reader()?;
        let writer: SharedWriter = Arc::new(Mutex::new(pair.master.take_writer()?));
        let inject_writer = writer.clone();
        let log = new_log_sink();
        let log_reader = log.clone();
        let cast = new_cast_sink();
        let cast_reader = cast.clone();
        let ring = new_ring_sink();
        let ring_reader = ring.clone();

        thread::spawn(move || {
            let mut armed = secret.is_some();
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => {
                        emit_closed(&app, &id);
                        break;
                    }
                    Ok(n) => {
                        let chunk = &buf[..n];
                        // Raw bytes, not a String: a read can split a UTF-8
                        // sequence, and xterm.js decodes the byte stream itself.
                        emit_data(&app, &id, chunk.to_vec());
                        write_log(&log_reader, chunk);
                        write_cast(&cast_reader, chunk);
                        push_ring(&ring_reader, chunk);

                        // Match the prompt's trailing colon to avoid firing on a
                        // pre-auth banner that merely contains the word.
                        if armed && (contains(chunk, b"assword:") || contains(chunk, b"assphrase")) {
                            if let Some(pw) = secret.as_deref() {
                                if let Ok(mut w) = inject_writer.lock() {
                                    let _ = w.write_all(pw.as_bytes());
                                    let _ = w.write_all(b"\r");
                                    let _ = w.flush();
                                }
                            }
                            armed = false; // one shot: never retry a wrong secret
                        }
                    }
                }
            }
        });

        Ok(Self {
            master: pair.master,
            writer,
            child: Mutex::new(child),
            log,
            cast,
            ring,
        })
    }
}

impl Transport for PtySession {
    fn write(&self, bytes: &[u8]) -> Result<()> {
        let mut w = self.writer.lock().unwrap();
        w.write_all(bytes)?;
        w.flush()?;
        Ok(())
    }

    fn resize(&self, rows: u16, cols: u16) -> Result<()> {
        self.master.resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })?;
        Ok(())
    }

    fn set_log(&self, path: Option<&str>) -> Result<()> {
        open_log(&self.log, path)
    }

    fn set_cast(&self, path: Option<&str>, cols: u16, rows: u16) -> Result<()> {
        open_cast(&self.cast, path, cols, rows)
    }

    fn recent(&self) -> Vec<u8> {
        ring_snapshot(&self.ring)
    }
}

impl Drop for PtySession {
    fn drop(&mut self) {
        // Kill the child so a *replaced* session's reader thread hits EOF and
        // stops emitting into the terminal (dropping a Child doesn't kill it).
        if let Ok(mut c) = self.child.lock() {
            let _ = c.kill();
        }
    }
}
