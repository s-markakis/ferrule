//! Control socket — ferrule's own daemon surface, so an external process (the
//! Claude Code MCP bridge) can see and drive the live sessions.
//!
//! Same framing as netssh: a 0600 Unix socket, one line-delimited JSON request
//! and one response per connection. Ops: ping / sessions / read / send.
//!
//! This is a way to type into live device sessions from outside the window, so
//! it is **off until the operator turns it on**, and scoped when it is on:
//!
//! - nothing but `ping` answers while agent access is disabled (the default at
//!   every launch — it is deliberately not persisted);
//! - a tab is invisible to the agent until it is individually shared;
//! - `send` additionally needs the global write switch, and a send to a tab
//!   tagged `prod` waits for a confirmation in the window;
//! - every send attempt, allowed or not, is appended to an audit log.
//!
//! What an agent reads back is device output: untrusted text. The scoping above
//! is what bounds the damage if that text talks the agent into something.

use crate::evidence;
use crate::transport::Transport;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

pub type Sessions = Arc<Mutex<HashMap<String, Arc<dyn Transport>>>>;

/// Asks the operator to approve a prod send: `(id, label, data) -> approved`.
pub type Confirm = Arc<dyn Fn(&str, &str, &str) -> bool + Send + Sync>;

/// What the control surface knows about a tab.
#[derive(Clone, Default)]
pub struct Tab {
    pub label: String,
    /// "prod" | "lab" | "staging" | "".
    pub env: String,
    /// Shared with the agent.
    pub agent: bool,
}

#[derive(Default)]
pub struct Agent {
    pub enabled: AtomicBool,
    /// Global write switch; without it the agent is read-only.
    pub send: AtomicBool,
    pub tabs: Mutex<HashMap<String, Tab>>,
    /// Where send attempts are recorded (JSON lines). `None` disables auditing
    /// only in tests.
    pub audit: Option<PathBuf>,
}

const MAX_SEND: usize = 64 * 1024;
const OFF: &str = "agent access is off — enable it in ferrule (⌘K → Agent access)";

impl Agent {
    fn record(&self, id: &str, tab: Option<&Tab>, data: &str, result: &str) {
        let Some(path) = &self.audit else { return };
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let line = json!({
            "ts": ts, "op": "send", "id": id,
            "label": tab.map(|t| t.label.as_str()).unwrap_or(""),
            "env": tab.map(|t| t.env.as_str()).unwrap_or(""),
            "bytes": data.len(), "data": data, "result": result,
        });
        if let Ok(mut f) = evidence::create_private(path, true) {
            let _ = writeln!(f, "{line}");
        }
    }
}

/// Handle one request. `confirm(id, label, data)` asks the operator to approve
/// a send to a prod tab and returns their answer (false on timeout).
pub fn dispatch(
    req: &Value,
    sessions: &Sessions,
    agent: &Agent,
    confirm: &dyn Fn(&str, &str, &str) -> bool,
) -> Value {
    let err = |m: &str| json!({ "ok": false, "error": m });
    let op = req.get("op").and_then(Value::as_str).unwrap_or("");
    let id = req.get("id").and_then(Value::as_str).unwrap_or("");
    let enabled = agent.enabled.load(Ordering::Relaxed);
    let can_send = agent.send.load(Ordering::Relaxed);

    if op == "ping" {
        return json!({ "ok": true, "app": "ferrule", "enabled": enabled, "send": enabled && can_send });
    }
    if !enabled {
        if op == "send" {
            let data = req.get("data").and_then(Value::as_str).unwrap_or("");
            agent.record(id, None, data, "refused: agent access off");
        }
        return err(OFF);
    }
    // Clone what we need and release the locks before any I/O or prompt.
    let tab = agent.tabs.lock().unwrap().get(id).cloned();
    let shared = tab.as_ref().filter(|t| t.agent);
    let session = || sessions.lock().unwrap().get(id).cloned();

    match op {
        "sessions" => {
            let live = sessions.lock().unwrap();
            let tabs = agent.tabs.lock().unwrap();
            let mut list: Vec<Value> = tabs
                .iter()
                .filter(|(id, t)| t.agent && live.contains_key(*id))
                .map(|(id, t)| json!({ "id": id, "label": t.label, "env": t.env }))
                .collect();
            list.sort_by(|a, b| a["label"].as_str().cmp(&b["label"].as_str()));
            json!({ "ok": true, "sessions": list, "send": can_send })
        }
        // An unshared tab and a nonexistent one get the same answer, so the
        // agent cannot probe for tabs it was not given.
        "read" => match (shared, session()) {
            (Some(_), Some(t)) => {
                json!({ "ok": true, "output": String::from_utf8_lossy(&t.recent()) })
            }
            _ => err("no such session"),
        },
        "send" => {
            let data = req.get("data").and_then(Value::as_str).unwrap_or("");
            let (Some(tab), Some(t)) = (shared, session()) else {
                agent.record(id, tab.as_ref(), data, "refused: tab not shared");
                return err("no such session");
            };
            if !can_send {
                agent.record(id, Some(tab), data, "refused: read-only");
                return err("agent access is read-only — enable sending in ferrule");
            }
            if data.len() > MAX_SEND {
                agent.record(id, Some(tab), "", "refused: too large");
                return err("data too large");
            }
            if tab.env == "prod" && !confirm(id, &tab.label, data) {
                agent.record(id, Some(tab), data, "declined by operator");
                return err("the operator declined this send to a prod session");
            }
            match t.write(data.as_bytes()) {
                Ok(()) => {
                    agent.record(id, Some(tab), data, "sent");
                    json!({ "ok": true })
                }
                Err(e) => {
                    agent.record(id, Some(tab), data, "write failed");
                    err(&format!("write failed: {e}"))
                }
            }
        }
        _ => err("unknown op"),
    }
}

// The control surface is a Unix domain socket. Windows std has no equivalent
// without a new dependency, so the Claude Code bridge is Unix-only for now;
// the rest of the app runs fine without it.
#[cfg(not(unix))]
pub fn start(_path: PathBuf, _sessions: Sessions, _agent: Arc<Agent>, _confirm: Confirm) {}

#[cfg(unix)]
pub use unix_impl::start;

#[cfg(unix)]
mod unix_impl {
    use super::{dispatch, Agent, Confirm, Sessions};
    use serde_json::{json, Value};
    use std::io::{Read, Write};
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::thread;
    use std::time::Duration;

    // A request is one short JSON line; anything slower or larger is not a
    // well-behaved client.
    const READ_TIMEOUT: Duration = Duration::from_secs(5);
    const MAX_REQUEST: usize = 256 * 1024;

    pub fn start(path: PathBuf, sessions: Sessions, agent: Arc<Agent>, confirm: Confirm) {
        thread::spawn(move || {
            let _ = std::fs::remove_file(&path); // clear a stale socket
            let listener = match UnixListener::bind(&path) {
                Ok(l) => l,
                Err(_) => return,
            };
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
            }
            for conn in listener.incoming().flatten() {
                let (s, a, c) = (sessions.clone(), agent.clone(), confirm.clone());
                thread::spawn(move || handle(conn, &s, &a, &*c));
            }
        });
    }

    fn handle(
        mut stream: UnixStream,
        sessions: &Sessions,
        agent: &Agent,
        confirm: &dyn Fn(&str, &str, &str) -> bool,
    ) {
        let _ = stream.set_read_timeout(Some(READ_TIMEOUT));
        let _ = stream.set_write_timeout(Some(READ_TIMEOUT));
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
                    if buf.len() > MAX_REQUEST {
                        return;
                    }
                }
                Err(_) => return, // includes the read timeout
            }
        }
        let end = buf.iter().position(|&b| b == b'\n').unwrap_or(buf.len());
        let resp = match serde_json::from_slice::<Value>(&buf[..end]) {
            Ok(req) => dispatch(&req, sessions, agent, confirm),
            Err(_) => json!({ "ok": false, "error": "malformed request" }),
        };
        let mut line = serde_json::to_vec(&resp).unwrap_or_default();
        line.push(b'\n');
        let _ = stream.write_all(&line);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use anyhow::Result;

    #[derive(Default)]
    struct Fake(Mutex<Vec<u8>>);

    impl Transport for Fake {
        fn write(&self, bytes: &[u8]) -> Result<()> {
            self.0.lock().unwrap().extend_from_slice(bytes);
            Ok(())
        }
        fn resize(&self, _: u16, _: u16) -> Result<()> {
            Ok(())
        }
        fn set_log(&self, _: Option<&str>, _: bool) -> Result<()> {
            Ok(())
        }
        fn set_cast(&self, _: Option<&str>, _: u16, _: u16) -> Result<()> {
            Ok(())
        }
        fn recent(&self) -> Vec<u8> {
            b"router#".to_vec()
        }
        fn ack(&self, _: usize) {}
    }

    struct Rig {
        sessions: Sessions,
        agent: Agent,
        fakes: HashMap<&'static str, Arc<Fake>>,
    }

    // Three live tabs: "lab" and "prod" shared with the agent, "private" not.
    fn rig() -> Rig {
        let mut live: HashMap<String, Arc<dyn Transport>> = HashMap::new();
        let mut fakes = HashMap::new();
        let agent = Agent::default();
        for (id, env, shared) in [
            ("lab", "lab", true),
            ("prod", "prod", true),
            ("private", "", false),
        ] {
            let f = Arc::new(Fake::default());
            live.insert(id.into(), f.clone());
            fakes.insert(id, f);
            agent.tabs.lock().unwrap().insert(
                id.into(),
                Tab {
                    label: id.into(),
                    env: env.into(),
                    agent: shared,
                },
            );
        }
        Rig {
            sessions: Arc::new(Mutex::new(live)),
            agent,
            fakes,
        }
    }

    fn call(r: &Rig, req: Value, approve: bool) -> Value {
        dispatch(&req, &r.sessions, &r.agent, &|_, _, _| approve)
    }

    fn typed(r: &Rig, id: &str) -> Vec<u8> {
        r.fakes[id].0.lock().unwrap().clone()
    }

    #[test]
    fn everything_but_ping_is_refused_while_off() {
        let r = rig();
        assert_eq!(call(&r, json!({"op":"ping"}), true)["enabled"], false);
        for op in ["sessions", "read", "send"] {
            let v = call(&r, json!({"op": op, "id": "lab", "data": "reload\r"}), true);
            assert_eq!(v["ok"], false, "{op} must be refused");
        }
        assert!(typed(&r, "lab").is_empty());
    }

    #[test]
    fn only_shared_tabs_are_visible() {
        let r = rig();
        r.agent.enabled.store(true, Ordering::Relaxed);
        let v = call(&r, json!({"op":"sessions"}), true);
        let ids: Vec<&str> = v["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["lab", "prod"]);
        assert_eq!(
            call(&r, json!({"op":"read","id":"lab"}), true)["output"],
            "router#"
        );
        // unshared and nonexistent are indistinguishable
        let a = call(&r, json!({"op":"read","id":"private"}), true);
        let b = call(&r, json!({"op":"read","id":"nope"}), true);
        assert_eq!(a, b);
        assert_eq!(a["ok"], false);
    }

    #[test]
    fn read_only_until_sending_is_enabled() {
        let r = rig();
        r.agent.enabled.store(true, Ordering::Relaxed);
        assert_eq!(
            call(&r, json!({"op":"send","id":"lab","data":"x"}), true)["ok"],
            false
        );
        assert!(typed(&r, "lab").is_empty());
        r.agent.send.store(true, Ordering::Relaxed);
        assert_eq!(
            call(
                &r,
                json!({"op":"send","id":"lab","data":"show ver\r"}),
                true
            )["ok"],
            true
        );
        assert_eq!(typed(&r, "lab"), b"show ver\r");
        // still never to a tab that was not shared
        assert_eq!(
            call(&r, json!({"op":"send","id":"private","data":"x"}), true)["ok"],
            false
        );
        assert!(typed(&r, "private").is_empty());
    }

    #[test]
    fn prod_sends_need_the_operator() {
        let r = rig();
        r.agent.enabled.store(true, Ordering::Relaxed);
        r.agent.send.store(true, Ordering::Relaxed);
        assert_eq!(
            call(
                &r,
                json!({"op":"send","id":"prod","data":"reload\r"}),
                false
            )["ok"],
            false
        );
        assert!(typed(&r, "prod").is_empty());
        assert_eq!(
            call(
                &r,
                json!({"op":"send","id":"prod","data":"show ip int br\r"}),
                true
            )["ok"],
            true
        );
        assert_eq!(typed(&r, "prod"), b"show ip int br\r");
        // lab never prompts: a declining operator is not consulted
        assert_eq!(
            call(&r, json!({"op":"send","id":"lab","data":"x"}), false)["ok"],
            true
        );
    }

    #[test]
    fn oversized_sends_are_refused() {
        let r = rig();
        r.agent.enabled.store(true, Ordering::Relaxed);
        r.agent.send.store(true, Ordering::Relaxed);
        let big = "a".repeat(MAX_SEND + 1);
        assert_eq!(
            call(&r, json!({"op":"send","id":"lab","data":big}), true)["ok"],
            false
        );
        assert!(typed(&r, "lab").is_empty());
    }

    #[test]
    fn send_attempts_are_audited() {
        let mut r = rig();
        let path = std::env::temp_dir().join(format!("ferrule-audit-{}.jsonl", std::process::id()));
        let _ = std::fs::remove_file(&path);
        r.agent.audit = Some(path.clone());
        call(&r, json!({"op":"send","id":"lab","data":"a"}), true); // off
        r.agent.enabled.store(true, Ordering::Relaxed);
        r.agent.send.store(true, Ordering::Relaxed);
        call(
            &r,
            json!({"op":"send","id":"lab","data":"show ver\r"}),
            true,
        );
        call(
            &r,
            json!({"op":"send","id":"prod","data":"reload\r"}),
            false,
        );
        let text = std::fs::read_to_string(&path).unwrap();
        let _ = std::fs::remove_file(&path);
        let results: Vec<String> = text
            .lines()
            .map(|l| {
                serde_json::from_str::<Value>(l).unwrap()["result"]
                    .as_str()
                    .unwrap()
                    .to_string()
            })
            .collect();
        assert_eq!(
            results,
            ["refused: agent access off", "sent", "declined by operator"]
        );
    }
}
