//! SSH port-forward / SOCKS tunnels as tracked `ssh -N` child processes.
//!
//! A pivot aid for authorized engagements: local (`-L`), remote (`-R`) and
//! dynamic SOCKS (`-D`) forwards, opened and killed from the UI. Like the SFTP
//! panel these run headless (`BatchMode=yes`), so they use key/agent auth and
//! fail fast rather than hanging on a password prompt with no tty.

use serde::Serialize;
use std::collections::HashMap;
use std::process::Child;
use std::sync::Mutex;

#[derive(Default)]
pub struct Tunnels(pub Mutex<HashMap<String, Tunnel>>);

pub struct Tunnel {
    pub child: Child,
    pub info: TunnelInfo,
}

// Killing the child tears the forward down; Drop makes close/quit reliable.
impl Drop for Tunnel {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[derive(Clone, Serialize)]
pub struct TunnelInfo {
    pub id: String,
    pub kind: String,   // "local" | "remote" | "dynamic"
    pub spec: String,   // the -L/-R/-D argument, shown in the UI
    pub target: String, // user@host[:port]
}
