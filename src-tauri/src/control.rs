//! Control socket — ferrule's own daemon surface, so an external process (the
//! Claude Code MCP bridge) can see and drive the live sessions.
//!
//! Same framing as netssh: a 0600 Unix socket, one line-delimited JSON request
//! and one response per connection. Ops: ping / sessions / read / send. `read`
//! returns the recent-output ring; `send` writes bytes to a session's input.

use crate::transport::Transport;
use std::collections::HashMap;
#[cfg(not(unix))]
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

type Sessions = Arc<Mutex<HashMap<String, Box<dyn Transport>>>>;
type Meta = Arc<Mutex<HashMap<String, String>>>;

// The control surface is a Unix domain socket. Windows std has no equivalent
// without a new dependency, so the Claude Code bridge is Unix-only for now;
// the rest of the app runs fine without it.
#[cfg(not(unix))]
pub fn start(_path: PathBuf, _sessions: Sessions, _meta: Meta) {}

#[cfg(unix)]
pub use unix_impl::start;

#[cfg(unix)]
mod unix_impl {
use super::{Meta, Sessions};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::thread;

pub fn start(path: PathBuf, sessions: Sessions, meta: Meta) {
    thread::spawn(move || {
        let _ = std::fs::remove_file(&path); // clear a stale socket
        let listener = match UnixListener::bind(&path) {
            Ok(l) => l,
            Err(_) => return,
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        }
        for conn in listener.incoming().flatten() {
            let (s, m) = (sessions.clone(), meta.clone());
            thread::spawn(move || handle(conn, s, m));
        }
    });
}

fn handle(mut stream: UnixStream, sessions: Sessions, meta: Meta) {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if buf.contains(&b'\n') {
                    break;
                }
            }
            Err(_) => return,
        }
    }
    let end = buf.iter().position(|&b| b == b'\n').unwrap_or(buf.len());
    let resp = match serde_json::from_slice::<Value>(&buf[..end]) {
        Ok(req) => dispatch(&req, &sessions, &meta),
        Err(_) => json!({ "ok": false, "error": "malformed request" }),
    };
    let mut line = serde_json::to_vec(&resp).unwrap_or_default();
    line.push(b'\n');
    let _ = stream.write_all(&line);
}

fn dispatch(req: &Value, sessions: &Sessions, meta: &Meta) -> Value {
    let op = req.get("op").and_then(Value::as_str).unwrap_or("");
    let id = req.get("id").and_then(Value::as_str).unwrap_or("");
    match op {
        "ping" => json!({ "ok": true, "app": "ferrule" }),
        "sessions" => {
            let sess = sessions.lock().unwrap();
            let m = meta.lock().unwrap();
            let list: Vec<Value> = sess
                .keys()
                .map(|id| json!({ "id": id, "label": m.get(id).cloned().unwrap_or_default() }))
                .collect();
            json!({ "ok": true, "sessions": list })
        }
        "read" => match sessions.lock().unwrap().get(id) {
            Some(t) => json!({ "ok": true, "output": String::from_utf8_lossy(&t.recent()) }),
            None => json!({ "ok": false, "error": "no such session" }),
        },
        "send" => {
            let data = req.get("data").and_then(Value::as_str).unwrap_or("");
            match sessions.lock().unwrap().get(id) {
                Some(t) => {
                    let _ = t.write(data.as_bytes());
                    json!({ "ok": true })
                }
                None => json!({ "ok": false, "error": "no such session" }),
            }
        }
        _ => json!({ "ok": false, "error": "unknown op" }),
    }
}
} // mod unix_impl
