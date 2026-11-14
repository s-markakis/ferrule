//! The one thing the frontend talks to: a byte sink it can write to and resize.
//!
//! Output always flows the other way, as `pty://data` events tagged with the
//! session id, regardless of what's behind the session — a local shell, an
//! `ssh` subprocess, or a serial port. This is the seam that lets the UI treat
//! every transport, and now every tab, the same way.

use crate::evidence;
use crate::textlog::{now_iso, LineStamper};
use crate::xmodem::Link;
use anyhow::Result;
use serde::Serialize;
use std::collections::VecDeque;
use std::fs::File;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender, TryRecvError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

// Sync as well as Send: sessions are held as `Arc<dyn Transport>` so a command
// can clone one out and release the session map before doing blocking I/O.
pub trait Transport: Send + Sync {
    fn write(&self, bytes: &[u8]) -> Result<()>;
    /// Propagate a terminal size change. Meaningless for serial (no-op there).
    fn resize(&self, rows: u16, cols: u16) -> Result<()>;
    /// Start (Some path) or stop (None) teeing this session's raw output to a
    /// file. The log captures the wire bytes, ANSI and all.
    /// `plain` writes readable text instead: escapes removed, a UTC timestamp
    /// on every line.
    fn set_log(&self, path: Option<&str>, plain: bool) -> Result<()>;
    /// Start (Some path) or stop (None) an asciinema cast recording.
    fn set_cast(&self, path: Option<&str>, cols: u16, rows: u16) -> Result<()>;
    /// A snapshot of the recent output ring — what the control socket (and thus
    /// Claude Code) reads back from a session.
    fn recent(&self) -> Vec<u8>;
    /// The frontend has rendered `n` more bytes (flow control, see `Flow`).
    fn ack(&self, n: usize);
    /// Assert a Break condition for `ms` (serial only) — how you interrupt a
    /// boot loader, e.g. to reach Cisco ROMMON.
    fn send_break(&self, _ms: u64) -> Result<()> {
        anyhow::bail!("Break is only meaningful on a serial session")
    }
    /// Take the line over for a file transfer. Until the returned link is
    /// dropped, received bytes go to it instead of the screen.
    fn link(&self) -> Result<Box<dyn Link>> {
        anyhow::bail!("file send needs a serial or raw TCP session")
    }
}

// --- taking the line over for a file transfer -------------------------------

/// The slot a reader thread checks before showing output.
#[derive(Clone, Default)]
pub struct Divert(Arc<Mutex<Option<std::sync::mpsc::Sender<u8>>>>);

impl Divert {
    /// Hand `chunk` to the transfer if one is running. True if it was taken.
    pub fn take(&self, chunk: &[u8]) -> bool {
        match self.0.lock().unwrap().as_ref() {
            Some(tx) => {
                for &b in chunk {
                    let _ = tx.send(b);
                }
                true
            }
            None => false,
        }
    }
}

type WriteFn = Box<dyn FnMut(&[u8]) -> std::io::Result<()> + Send>;

/// A transfer's exclusive hold on a session. Dropping it gives the line back.
pub struct DivertLink {
    rx: Receiver<u8>,
    divert: Divert,
    write: WriteFn,
}

impl DivertLink {
    pub fn open(divert: &Divert, write: WriteFn) -> Result<Self> {
        let mut slot = divert.0.lock().unwrap();
        if slot.is_some() {
            anyhow::bail!("a file transfer is already running on this session");
        }
        let (tx, rx) = std::sync::mpsc::channel();
        *slot = Some(tx);
        Ok(Self {
            rx,
            divert: divert.clone(),
            write,
        })
    }
}

impl Link for DivertLink {
    fn send(&mut self, bytes: &[u8]) -> std::io::Result<()> {
        (self.write)(bytes)
    }

    fn recv(&mut self, timeout: Duration) -> Option<u8> {
        self.rx.recv_timeout(timeout).ok()
    }
}

impl Drop for DivertLink {
    fn drop(&mut self) {
        *self.divert.0.lock().unwrap() = None;
    }
}

// --- recent-output ring ----------------------------------------------------

/// A bounded ring of recent output bytes, shared with the reader thread so the
/// control socket can read a session back without the frontend.
pub type RingSink = Arc<Mutex<VecDeque<u8>>>;

const RING_CAP: usize = 64 * 1024;

fn push_ring(sink: &RingSink, chunk: &[u8]) {
    if let Ok(mut r) = sink.lock() {
        r.extend(chunk.iter().copied());
        let over = r.len().saturating_sub(RING_CAP);
        if over > 0 {
            r.drain(0..over);
        }
    }
}

// --- evidence files (log + cast) -------------------------------------------

/// An evidence file being written. Closing it (stop, or the session going
/// away) hands the path to `evidence::seal`, which encrypts it at rest when
/// that is enabled.
struct EvFile {
    file: File,
    path: PathBuf,
}

impl Drop for EvFile {
    fn drop(&mut self) {
        let _ = self.file.flush();
        evidence::finish_in_background(self.path.clone());
    }
}

struct LogOut {
    out: EvFile,
    /// Set for a plain-text log; the raw log writes bytes straight through.
    plain: Option<LineStamper>,
}

impl Drop for LogOut {
    fn drop(&mut self) {
        // Don't lose an unterminated last line (usually the prompt).
        if let Some(st) = self.plain.as_mut() {
            let _ = self.out.file.write_all(&st.finish(&now_iso));
        }
    }
}

type LogSink = Arc<Mutex<Option<LogOut>>>;

struct CastWriter {
    out: EvFile,
    start: Instant,
}

type CastSink = Arc<Mutex<Option<CastWriter>>>;

/// Everything a session's output is copied to besides the screen: the log
/// file, the cast recording, and the recent-output ring. Cloned into the
/// reader thread; the toggles work while it runs.
#[derive(Clone)]
pub struct Tee {
    log: LogSink,
    cast: CastSink,
    ring: RingSink,
}

impl Tee {
    pub fn new() -> Self {
        Self {
            log: Arc::new(Mutex::new(None)),
            cast: Arc::new(Mutex::new(None)),
            ring: Arc::new(Mutex::new(VecDeque::new())),
        }
    }

    /// Copy one chunk of output to every active sink. The log is flushed per
    /// write so it survives a crash and stays current for `tail -f`.
    pub fn feed(&self, chunk: &[u8]) {
        if let Ok(mut g) = self.log.lock() {
            if let Some(l) = g.as_mut() {
                let _ = match l.plain.as_mut() {
                    Some(st) => l.out.file.write_all(&st.feed(chunk, &now_iso)),
                    None => l.out.file.write_all(chunk),
                };
                let _ = l.out.file.flush();
            }
        }
        if let Ok(mut g) = self.cast.lock() {
            if let Some(w) = g.as_mut() {
                let t = w.start.elapsed().as_secs_f64();
                // Lossy is fine: a chunk may split a UTF-8 sequence, and the
                // cast format carries text, not raw bytes.
                let text = String::from_utf8_lossy(chunk);
                if let Ok(line) = serde_json::to_string(&(t, "o", text.as_ref())) {
                    let _ = writeln!(w.out.file, "{line}");
                    let _ = w.out.file.flush();
                }
            }
        }
        push_ring(&self.ring, chunk);
    }

    pub fn set_log(&self, path: Option<&str>, plain: bool) -> Result<()> {
        let mut g = self.log.lock().unwrap();
        *g = match path {
            Some(p) => Some(LogOut {
                out: EvFile {
                    file: evidence::create_private(p.as_ref(), true)?,
                    path: p.into(),
                },
                plain: plain.then(LineStamper::default),
            }),
            None => None, // dropping it closes (and seals/hashes) the file
        };
        Ok(())
    }

    /// asciinema cast v2 — a replayable transcript with timing, for engagement
    /// evidence. The header plus one `[t,"o",data]` event per chunk.
    pub fn set_cast(&self, path: Option<&str>, cols: u16, rows: u16) -> Result<()> {
        let mut g = self.cast.lock().unwrap();
        *g = match path {
            Some(p) => {
                let mut file = evidence::create_private(p.as_ref(), false)?;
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
                Some(CastWriter {
                    out: EvFile {
                        file,
                        path: p.into(),
                    },
                    start: Instant::now(),
                })
            }
            None => None,
        };
        Ok(())
    }

    pub fn recent(&self) -> Vec<u8> {
        self.ring
            .lock()
            .map(|r| r.iter().copied().collect())
            .unwrap_or_default()
    }
}

// --- output to the webview --------------------------------------------------

/// Bytes handed to the webview that it has not yet reported rendering. When a
/// device floods output faster than xterm can draw it, the emitter pauses at
/// `HIGH` until the frontend's acks bring this back under `LOW`; the bounded
/// channel behind it then blocks the reader, and the PTY blocks the child.
#[derive(Default)]
pub struct Flow {
    pending: AtomicUsize,
}

const HIGH: usize = 4 * 1024 * 1024;
const LOW: usize = 1024 * 1024;
// Never stall a terminal on a missing ack: after this long, assume the
// frontend isn't acking and carry on unthrottled.
const ACK_WAIT: Duration = Duration::from_secs(3);
// Coalesce reads into events of at most this size.
const BATCH: usize = 256 * 1024;

impl Flow {
    pub fn ack(&self, n: usize) {
        // Saturating: a reconnect reuses the tab id, so acks for the previous
        // process's output can arrive against a fresh counter.
        // (A hand-written CAS loop: `fetch_update` is deprecated on newer
        // toolchains and its replacement is missing on older ones.)
        let mut cur = self.pending.load(Ordering::Relaxed);
        while let Err(seen) = self.pending.compare_exchange_weak(
            cur,
            cur.saturating_sub(n),
            Ordering::Relaxed,
            Ordering::Relaxed,
        ) {
            cur = seen;
        }
    }
}

#[derive(Clone, Serialize)]
struct Output<'a> {
    id: &'a str,
    /// Base64 of the raw bytes. A read can split a UTF-8 sequence, so this
    /// can't be a string of text; and a JSON number array costs ~4 bytes per
    /// byte to serialize and parse.
    b64: String,
}

/// Why a session ended, for the frontend's reconnect decision.
#[derive(Clone, Default, Serialize)]
pub struct Exit {
    /// The child's exit status, when there is a child and it was reaped.
    pub code: Option<u32>,
    /// A stored password was typed in and the login still did not succeed —
    /// retrying would replay it, which is how accounts get locked out.
    pub auth_failed: bool,
}

#[derive(Clone, Serialize)]
struct Closed<'a> {
    id: &'a str,
    #[serde(flatten)]
    exit: Exit,
}

enum Msg {
    Data(Vec<u8>),
    Closed(Exit),
}

/// The reader thread's handle on the webview. Data and the final close share
/// one ordered channel, so `pty://exit` can never overtake output.
pub struct Out {
    tx: SyncSender<Msg>,
}

impl Out {
    pub fn data(&self, bytes: &[u8]) {
        let _ = self.tx.send(Msg::Data(bytes.to_vec()));
    }

    pub fn closed(&self, exit: Exit) {
        let _ = self.tx.send(Msg::Closed(exit));
    }
}

/// Start the emitter thread for session `id` and return the reader's handle.
pub fn spawn_out(app: AppHandle, id: String, flow: Arc<Flow>) -> Out {
    let (tx, rx) = sync_channel::<Msg>(64);
    thread::spawn(move || emit_loop(&app, &id, &rx, &flow));
    Out { tx }
}

fn emit_loop(app: &AppHandle, id: &str, rx: &Receiver<Msg>, flow: &Flow) {
    while let Ok(first) = rx.recv() {
        let mut buf = match first {
            Msg::Data(d) => d,
            Msg::Closed(exit) => {
                let _ = app.emit("pty://exit", Closed { id, exit });
                return;
            }
        };
        // Drain whatever else is already queued into the same event.
        let mut closed = None;
        while buf.len() < BATCH {
            match rx.try_recv() {
                Ok(Msg::Data(d)) => buf.extend_from_slice(&d),
                Ok(Msg::Closed(exit)) => {
                    closed = Some(exit);
                    break;
                }
                Err(TryRecvError::Empty | TryRecvError::Disconnected) => break,
            }
        }
        let n = buf.len();
        let _ = app.emit(
            "pty://data",
            Output {
                id,
                b64: base64(&buf),
            },
        );
        if let Some(exit) = closed {
            let _ = app.emit("pty://exit", Closed { id, exit });
            return;
        }
        if flow.pending.fetch_add(n, Ordering::Relaxed) + n > HIGH {
            let deadline = Instant::now() + ACK_WAIT;
            while flow.pending.load(Ordering::Relaxed) > LOW {
                if Instant::now() >= deadline {
                    flow.pending.store(0, Ordering::Relaxed);
                    break;
                }
                thread::sleep(Duration::from_millis(5));
            }
        }
    }
}

/// Standard base64 with padding. Hand-rolled to keep the dependency list short;
/// the frontend decodes it with `atob`.
pub fn base64(bytes: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for c in bytes.chunks(3) {
        let n = (u32::from(c[0]) << 16)
            | (u32::from(*c.get(1).unwrap_or(&0)) << 8)
            | u32::from(*c.get(2).unwrap_or(&0));
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 {
            T[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if c.len() > 2 {
            T[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_rfc4648_vectors() {
        for (i, o) in [
            ("", ""),
            ("f", "Zg=="),
            ("fo", "Zm8="),
            ("foo", "Zm9v"),
            ("foob", "Zm9vYg=="),
            ("fooba", "Zm9vYmE="),
            ("foobar", "Zm9vYmFy"),
        ] {
            assert_eq!(base64(i.as_bytes()), o);
        }
        assert_eq!(base64(&[0xff, 0xfe, 0x00]), "//4A");
    }

    #[test]
    fn ring_keeps_only_the_tail() {
        let tee = Tee::new();
        tee.feed(&vec![b'a'; RING_CAP]);
        tee.feed(b"tail");
        let r = tee.recent();
        assert_eq!(r.len(), RING_CAP);
        assert!(r.ends_with(b"tail"));
    }

    #[test]
    fn stale_acks_saturate() {
        let f = Flow::default();
        f.pending.store(10, Ordering::Relaxed);
        f.ack(50);
        assert_eq!(f.pending.load(Ordering::Relaxed), 0);
    }
}
