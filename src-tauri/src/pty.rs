//! A command running under a PTY — the one transport primitive ferrule needs.
//!
//! Step 1 ran a local shell here; step 2 runs the system `ssh` binary through
//! the exact same path, which is why ferrule speaks every algorithm the user's
//! OpenSSH speaks (legacy kex/ciphers included) for free. Output is pumped to
//! the webview as `pty://data` events; input and resize come back in through
//! Tauri commands.

use crate::transport::{spawn_out, Exit, Flow, Tee, Transport};
use anyhow::Result;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::AppHandle;
use zeroize::Zeroizing;

type SharedWriter = Arc<Mutex<Box<dyn Write + Send>>>;
type SharedChild = Arc<Mutex<Box<dyn Child + Send + Sync>>>;

/// Types a stored password at ssh's password prompt — once, and only there.
///
/// The risk this is built around: the PTY carries the *whole* session, so a
/// naive "saw `assword:`" matcher will also fire on `sudo`, on Cisco `enable`,
/// on a jump host's prompt, or on a file that merely contains the word, and
/// type the secret into a live shell (and so into the log, the cast and the
/// recent-output ring). So:
///
/// - the prompt must be the **end** of the output so far, on a short line;
/// - through a jump host only OpenSSH's own `user@<host>'s password:` form for
///   *this* host counts, since a bare `Password:` could be the bastion asking;
/// - it disarms for good the moment ssh reports the login succeeded (the
///   `LocalCommand` marker, see `auth_marker`), or after `WINDOW`;
/// - it fires at most once — a wrong secret is never retried.
pub struct AutoLogin {
    secret: Zeroizing<String>,
    host: String,
    strict: bool,
    marker: Vec<u8>,
    tail: Vec<u8>,
    deadline: Instant,
    armed: bool,
    sent: bool,
    authed: bool,
}

const WINDOW: Duration = Duration::from_secs(120);
const TAIL: usize = 512;

/// The escape sequence ssh's `LocalCommand` prints once authentication has
/// succeeded. An OSC with a private number, so a terminal ignores it; the
/// nonce is per-session and never sent to the remote.
pub fn auth_marker(nonce: &str) -> Vec<u8> {
    format!("\x1b]7717;{nonce}\x07").into_bytes()
}

/// The `LocalCommand` that prints `auth_marker(nonce)`. `nonce` must be
/// alphanumeric: ssh expands `%` tokens in this string and a shell runs it.
pub fn auth_marker_command(nonce: &str) -> String {
    debug_assert!(nonce.chars().all(|c| c.is_ascii_alphanumeric()));
    format!("printf '\\033]7717;{nonce}\\007'")
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

impl AutoLogin {
    pub fn new(
        secret: Zeroizing<String>,
        host: &str,
        via_jump: bool,
        nonce: &str,
        now: Instant,
    ) -> Self {
        Self {
            secret,
            host: host.to_ascii_lowercase(),
            strict: via_jump,
            marker: auth_marker(nonce),
            tail: Vec::new(),
            deadline: now + WINDOW,
            armed: true,
            sent: false,
            authed: false,
        }
    }

    /// Feed one chunk of output. Returns the bytes to show (the auth marker
    /// removed) and whether the secret should be typed now.
    pub fn feed(&mut self, chunk: &[u8], now: Instant) -> (Vec<u8>, bool) {
        self.tail.extend_from_slice(chunk);
        let mut shown = chunk.to_vec();
        if !self.authed && find(&self.tail, &self.marker).is_some() {
            self.authed = true;
            self.armed = false;
            // Strip it when it arrived whole; a marker split across reads is
            // left in, which a terminal ignores anyway.
            if let Some(i) = find(&shown, &self.marker) {
                shown.drain(i..i + self.marker.len());
            }
        }
        let over = self.tail.len().saturating_sub(TAIL);
        self.tail.drain(..over);
        if self.armed && now >= self.deadline {
            self.armed = false;
        }
        let fire = self.armed && self.at_password_prompt();
        if fire {
            self.armed = false;
            self.sent = true;
        }
        (shown, fire)
    }

    fn at_password_prompt(&self) -> bool {
        let text = String::from_utf8_lossy(&self.tail).to_ascii_lowercase();
        let line = text.rsplit(['\n', '\r']).next().unwrap_or("").trim();
        if line.len() > 120 || !line.ends_with("password:") {
            return false;
        }
        let exact = line.ends_with(&format!("@{}'s password:", self.host));
        exact || (!self.strict && (line == "password:" || line.ends_with("'s password:")))
    }

    pub fn secret(&self) -> &str {
        &self.secret
    }

    /// The secret was typed and the login never completed.
    pub fn failed(&self) -> bool {
        self.sent && !self.authed
    }
}

pub struct PtySession {
    // MasterPty is Send but not Sync; Transport must be both.
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: SharedWriter,
    child: SharedChild,
    tee: Tee,
    flow: Arc<Flow>,
    /// A file to remove when the session goes away (its ssh control socket).
    cleanup: Option<PathBuf>,
}

impl PtySession {
    /// Run `cmd` under a fresh PTY and pump its output to the tab `id`.
    ///
    /// `login`, when set, types a vault password at ssh's password prompt (see
    /// `AutoLogin`). The secret is only ever *written* in — it never goes into
    /// a `pty://data` event, and ssh's prompt has echo off.
    pub fn spawn(
        id: String,
        mut cmd: CommandBuilder,
        rows: u16,
        cols: u16,
        app: AppHandle,
        mut login: Option<AutoLogin>,
        cleanup: Option<PathBuf>,
    ) -> Result<Self> {
        cmd.env("TERM", "xterm-256color");

        let pty_system = native_pty_system();
        let pair = pty_system.openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })?;

        let child: SharedChild = Arc::new(Mutex::new(pair.slave.spawn_command(cmd)?));
        // Drop the slave handle so the reader sees EOF once the child exits.
        drop(pair.slave);

        let mut reader = pair.master.try_clone_reader()?;
        let writer: SharedWriter = Arc::new(Mutex::new(pair.master.take_writer()?));
        let inject_writer = writer.clone();
        let tee = Tee::new();
        let tee_reader = tee.clone();
        let flow = Arc::new(Flow::default());
        let out = spawn_out(app, id, flow.clone());
        let child_reader = child.clone();

        thread::spawn(move || {
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let chunk = &buf[..n];
                        let Some(al) = login.as_mut() else {
                            out.data(chunk);
                            tee_reader.feed(chunk);
                            continue;
                        };
                        let (shown, fire) = al.feed(chunk, Instant::now());
                        out.data(&shown);
                        tee_reader.feed(&shown);
                        if fire {
                            if let Ok(mut w) = inject_writer.lock() {
                                let _ = w.write_all(al.secret().as_bytes());
                                let _ = w.write_all(b"\r");
                                let _ = w.flush();
                            }
                        }
                    }
                }
            }
            out.closed(Exit {
                code: reap(&child_reader),
                auth_failed: login.as_ref().is_some_and(AutoLogin::failed),
            });
        });

        Ok(Self {
            master: Mutex::new(pair.master),
            writer,
            child,
            tee,
            flow,
            cleanup,
        })
    }
}

/// Collect the child's exit status after EOF. EOF normally means it has exited,
/// but a child can close its tty and linger, so don't wait indefinitely.
fn reap(child: &SharedChild) -> Option<u32> {
    for _ in 0..40 {
        if let Ok(mut c) = child.lock() {
            if let Ok(Some(status)) = c.try_wait() {
                return Some(status.exit_code());
            }
        }
        thread::sleep(Duration::from_millis(25));
    }
    None
}

impl Transport for PtySession {
    fn write(&self, bytes: &[u8]) -> Result<()> {
        let mut w = self.writer.lock().unwrap();
        w.write_all(bytes)?;
        w.flush()?;
        Ok(())
    }

    fn resize(&self, rows: u16, cols: u16) -> Result<()> {
        self.master.lock().unwrap().resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })?;
        Ok(())
    }

    fn set_log(&self, path: Option<&str>, plain: bool) -> Result<()> {
        self.tee.set_log(path, plain)
    }

    fn set_cast(&self, path: Option<&str>, cols: u16, rows: u16) -> Result<()> {
        self.tee.set_cast(path, cols, rows)
    }

    fn recent(&self) -> Vec<u8> {
        self.tee.recent()
    }

    fn ack(&self, n: usize) {
        self.flow.ack(n);
    }
}

impl Drop for PtySession {
    fn drop(&mut self) {
        // Kill the child so a *replaced* session's reader thread hits EOF and
        // stops emitting into the terminal (dropping a Child doesn't kill it),
        // then wait on it so it doesn't linger as a zombie. Off-thread: the
        // reader may briefly hold the lock while it reaps.
        let child = self.child.clone();
        let cleanup = self.cleanup.take();
        thread::spawn(move || {
            if let Ok(mut c) = child.lock() {
                let _ = c.kill();
                let _ = c.wait();
            }
            if let Some(p) = cleanup {
                let _ = std::fs::remove_file(p);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn al(host: &str, jump: bool) -> (AutoLogin, Instant) {
        let now = Instant::now();
        (
            AutoLogin::new(Zeroizing::new("s3cret".into()), host, jump, "N0NCE", now),
            now,
        )
    }

    #[test]
    fn fires_once_at_the_ssh_password_prompt() {
        let (mut a, now) = al("10.0.0.1", false);
        assert!(!a.feed(b"Warning: Permanently added '10.0.0.1'\r\n", now).1);
        assert!(a.feed(b"admin@10.0.0.1's password: ", now).1);
        // a wrong secret is never retried
        assert!(
            !a.feed(
                b"\r\nPermission denied, please try again.\r\nadmin@10.0.0.1's password: ",
                now
            )
            .1
        );
        assert!(a.failed());
    }

    #[test]
    fn prompt_split_across_reads_still_matches() {
        let (mut a, now) = al("sw1", false);
        assert!(!a.feed(b"admin@sw1's pass", now).1);
        assert!(a.feed(b"word: ", now).1);
    }

    #[test]
    fn keyboard_interactive_prompt_matches_without_a_jump() {
        let (mut a, now) = al("r1", false);
        assert!(a.feed(b"Password: ", now).1);
    }

    #[test]
    fn ignores_the_word_when_it_is_not_the_trailing_prompt() {
        let (mut a, now) = al("h", false);
        for noise in [
            &b"Unauthorized access prohibited. Password: required.\r\n"[..],
            b"[sudo] password for admin: ",
            b"Enter passphrase for key '/Users/x/.ssh/id_ed25519': ",
            b"password: hunter2\r\n$ ",
            b"New password: \r\nRetype new password:\r\nrouter# ",
        ] {
            assert!(
                !a.feed(noise, now).1,
                "fired on {:?}",
                String::from_utf8_lossy(noise)
            );
        }
    }

    #[test]
    fn jump_host_prompts_never_receive_the_target_secret() {
        let (mut a, now) = al("10.9.9.9", true);
        assert!(!a.feed(b"ops@bastion's password: ", now).1);
        assert!(!a.feed(b"\r\nPassword: ", now).1);
        assert!(a.feed(b"\r\nadmin@10.9.9.9's password: ", now).1);
    }

    #[test]
    fn disarms_for_good_once_ssh_reports_login() {
        let (mut a, now) = al("h", false);
        let mut chunk = b"Last login: today\r\n".to_vec();
        chunk.extend_from_slice(&auth_marker("N0NCE"));
        chunk.extend_from_slice(b"$ ");
        let (shown, fire) = a.feed(&chunk, now);
        assert!(!fire);
        assert_eq!(
            shown, b"Last login: today\r\n$ ",
            "marker stripped from output"
        );
        // key auth succeeded with no prompt; a later prompt must not get it
        assert!(!a.feed(b"sudo -s\r\nPassword: ", now).1);
        assert!(!a.feed(b"\r\nrouter>enable\r\nPassword: ", now).1);
        assert!(!a.failed());
    }

    #[test]
    fn marker_split_across_reads_still_disarms() {
        let (mut a, now) = al("h", false);
        let m = auth_marker("N0NCE");
        assert!(!a.feed(&m[..4], now).1);
        assert!(!a.feed(&m[4..], now).1);
        assert!(!a.feed(b"Password: ", now).1);
    }

    #[test]
    fn a_wrong_nonce_is_not_a_login() {
        let (mut a, now) = al("h", false);
        a.feed(&auth_marker("FORGED"), now);
        assert!(a.feed(b"\r\nPassword: ", now).1);
    }

    #[test]
    fn disarms_after_the_window() {
        let (mut a, now) = al("h", false);
        assert!(!a.feed(b"Password: ", now + WINDOW).1);
    }

    #[test]
    fn success_after_sending_is_not_a_failure() {
        let (mut a, now) = al("h", false);
        assert!(a.feed(b"u@h's password: ", now).1);
        a.feed(&auth_marker("N0NCE"), now);
        assert!(!a.failed());
    }

    #[test]
    fn marker_command_prints_the_marker() {
        assert_eq!(auth_marker_command("abc"), "printf '\\033]7717;abc\\007'");
    }
}
