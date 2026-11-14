//! Bridge to the netssh broker daemon.
//!
//! netssh holds live interactive sessions to network devices in a background
//! daemon, reachable over a 0600 Unix socket with line-delimited JSON — the
//! same wire its MCP server (and thus golem) uses. ferrule speaks it directly,
//! so a session opened in netssh is visible and drivable here, and vice versa:
//! the human terminal and the AI agent meet on the *same* session.
//!
//! This is command-oriented (run → cleaned output), not a raw PTY stream, so it
//! surfaces as a console pane rather than an xterm tab.

use anyhow::Result;
use serde_json::{json, Value};

// netssh's broker speaks over a Unix domain socket, so the bridge is Unix-only.
// On Windows the commands still exist but report the broker as unreachable.
#[cfg(not(unix))]
fn request(_req: &Value, _timeout_secs: u64) -> Result<Value> {
    anyhow::bail!("netssh bridge requires a Unix socket (not available on Windows)")
}

#[cfg(unix)]
use unix_impl::request;

#[cfg(unix)]
mod unix_impl {
    use anyhow::{Context, Result};
    use serde_json::Value;
    use std::io::{Read, Write};
    use std::os::unix::net::UnixStream;
    use std::path::PathBuf;
    use std::time::Duration;

    fn socket_path() -> PathBuf {
        if let Ok(p) = std::env::var("NETSSH_SOCK") {
            if !p.is_empty() {
                return PathBuf::from(p);
            }
        }
        let base = std::env::var("XDG_STATE_HOME")
            .ok()
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                PathBuf::from(std::env::var("HOME").unwrap_or_default())
                    .join(".local")
                    .join("state")
            });
        base.join("netssh").join("d.sock")
    }

    /// One request object, one response object, per connection (netssh's framing).
    pub fn request(req: &Value, timeout_secs: u64) -> Result<Value> {
        let path = socket_path();
        let mut sock = UnixStream::connect(&path)
            .with_context(|| format!("netssh daemon not reachable at {}", path.display()))?;
        sock.set_read_timeout(Some(Duration::from_secs(timeout_secs)))?;
        sock.set_write_timeout(Some(Duration::from_secs(10)))?;

        let mut line = serde_json::to_vec(req)?;
        line.push(b'\n');
        sock.write_all(&line)?;

        let mut buf = Vec::new();
        let mut chunk = [0u8; 8192];
        loop {
            let n = sock.read(&mut chunk)?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
            if buf.contains(&b'\n') {
                break;
            }
        }
        let end = buf.iter().position(|&b| b == b'\n').unwrap_or(buf.len());
        serde_json::from_slice(&buf[..end]).context("malformed netssh reply")
    }
} // mod unix_impl

#[tauri::command(async)]
pub fn netssh_up() -> bool {
    request(&json!({ "op": "ping" }), 5)
        .ok()
        .and_then(|v| v.get("ok").and_then(Value::as_bool))
        .unwrap_or(false)
}

#[tauri::command(async)]
pub fn netssh_sessions() -> Result<Value, String> {
    request(&json!({ "op": "sessions" }), 10).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn netssh_run(sid: String, cmd: String) -> Result<Value, String> {
    request(&json!({ "op": "run", "sid": sid, "cmd": cmd }), 130).map_err(|e| e.to_string())
}
