//! One local shell running under a PTY.
//!
//! Step 1 of the roadmap: a single session. Output is pumped to the webview as
//! `pty://data` events; input and resize come back in through Tauri commands.
//! Later transports (SSH, serial) implement the same byte-pipe contract so the
//! frontend never learns what is on the other end.

use anyhow::Result;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use std::io::{Read, Write};
use std::sync::Mutex;
use std::thread;
use tauri::{AppHandle, Emitter};

pub struct PtySession {
    master: Box<dyn MasterPty + Send>,
    writer: Mutex<Box<dyn Write + Send>>,
    // Held so the child is reaped on drop, not left as a zombie.
    _child: Box<dyn Child + Send + Sync>,
}

impl PtySession {
    pub fn spawn(rows: u16, cols: u16, app: AppHandle) -> Result<Self> {
        let pty_system = native_pty_system();
        let pair = pty_system.openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })?;

        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
        let mut cmd = CommandBuilder::new(shell);
        cmd.env("TERM", "xterm-256color");
        if let Ok(home) = std::env::var("HOME") {
            cmd.cwd(home);
        }

        let child = pair.slave.spawn_command(cmd)?;
        // Drop the slave handle so the reader sees EOF once the child exits.
        drop(pair.slave);

        let mut reader = pair.master.try_clone_reader()?;
        let writer = pair.master.take_writer()?;

        thread::spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => {
                        let _ = app.emit("pty://exit", ());
                        break;
                    }
                    Ok(n) => {
                        // Raw bytes, not a String: a read can split a UTF-8
                        // sequence, and xterm.js decodes the byte stream itself.
                        let _ = app.emit("pty://data", buf[..n].to_vec());
                    }
                }
            }
        });

        Ok(Self {
            master: pair.master,
            writer: Mutex::new(writer),
            _child: child,
        })
    }

    pub fn write(&self, bytes: &[u8]) -> Result<()> {
        let mut w = self.writer.lock().unwrap();
        w.write_all(bytes)?;
        w.flush()?;
        Ok(())
    }

    pub fn resize(&self, rows: u16, cols: u16) -> Result<()> {
        self.master.resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })?;
        Ok(())
    }
}
