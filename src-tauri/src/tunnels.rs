//! SSH port-forward / SOCKS tunnels: local (`-L`), remote (`-R`) and dynamic
//! SOCKS (`-D`) forwards, opened and closed from the UI. A pivot aid for
//! authorized engagements.
//!
//! Two ways to carry one:
//!
//! - **Riding the tab** — when the SSH tab the tunnel was opened from has a live
//!   control socket, the forward is added to *that* connection (`ssh -O
//!   forward`) and removed with `-O cancel`. Nothing re-authenticates, so it
//!   works for password and jump-host sessions; it ends when the tab does.
//! - **Standalone** — otherwise a tracked headless `ssh -N` child. It runs with
//!   `BatchMode=yes`, so it needs key/agent auth and fails fast rather than
//!   hanging on a password prompt with no tty.

use crate::sshargs::{check_endpoint, Mux, Target};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

#[derive(Deserialize)]
pub struct TunnelReq {
    pub kind: String,         // "local" | "remote" | "dynamic"
    pub bind: String,         // local: "127.0.0.1:8080"; dynamic: the SOCKS bind
    pub dest: Option<String>, // local/remote: "10.0.0.1:80"
    pub host: String,
    pub user: Option<String>,
    pub port: Option<u16>,
    pub legacy: bool,
    pub jump: Option<String>,
    /// The tab this was opened from.
    pub via: Option<String>,
}

#[derive(Clone, Serialize)]
pub struct TunnelInfo {
    pub id: String,
    pub kind: String,   // "local" | "remote" | "dynamic"
    pub spec: String,   // the -L/-R/-D argument, shown in the UI
    pub target: String, // user@host
    /// True when the forward lives on the tab's own connection.
    pub shared: bool,
}

enum Carrier {
    Child(Child),
    /// Forward held by a tab's ssh master; these args cancel it.
    Mux {
        ssh: String,
        ctl: PathBuf,
        cancel: Vec<String>,
    },
}

pub struct Tunnel {
    carrier: Carrier,
    info: TunnelInfo,
}

// Tearing down on Drop makes close/quit reliable for both carriers.
impl Drop for Tunnel {
    fn drop(&mut self) {
        match &mut self.carrier {
            Carrier::Child(c) => {
                let _ = c.kill();
                let _ = c.wait();
            }
            Carrier::Mux { ssh, ctl, cancel } => {
                if ctl.exists() {
                    let _ = Command::new(&*ssh)
                        .args(&*cancel)
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .status();
                }
            }
        }
    }
}

impl Tunnel {
    fn alive(&mut self) -> bool {
        match &mut self.carrier {
            Carrier::Child(c) => !matches!(c.try_wait(), Ok(Some(_))),
            // The master removes its socket when it exits.
            Carrier::Mux { ctl, .. } => ctl.exists(),
        }
    }
}

/// The `-L`/`-R`/`-D` flag and its argument for a request.
fn forward_spec(req: &TunnelReq) -> Result<(&'static str, String), String> {
    let bind =
        check_endpoint(&req.bind).map_err(|_| "bind address/port is required".to_string())?;
    match req.kind.as_str() {
        "dynamic" => Ok(("-D", bind.to_string())),
        "local" | "remote" => {
            let dest = check_endpoint(req.dest.as_deref().unwrap_or(""))
                .map_err(|_| "destination host:port is required".to_string())?;
            Ok((
                if req.kind == "local" { "-L" } else { "-R" },
                format!("{bind}:{dest}"),
            ))
        }
        _ => Err("unknown tunnel kind".into()),
    }
}

#[derive(Default)]
pub struct Tunnels(Mutex<HashMap<String, Tunnel>>);

impl Tunnels {
    pub fn open(
        &self,
        ssh: &str,
        req: &TunnelReq,
        ctl: Option<PathBuf>,
        stamp: &str,
    ) -> Result<TunnelInfo, String> {
        let (flag, spec) = forward_spec(req)?;
        let target = Target {
            host: &req.host,
            user: req.user.as_deref(),
            port: req.port,
            legacy: req.legacy,
            jump: req.jump.as_deref(),
        };
        let dest = target.dest()?;

        let (carrier, tag) = if let Some(ctl) = ctl {
            // `-O <cmd>` talks to the master and returns; the forward stays on
            // the master until cancelled.
            let ctl_args = |op: &str| -> Result<Vec<String>, String> {
                let mut a = target.options("-p", Mux::Client(&ctl))?;
                a.extend(["-O".into(), op.into(), flag.into(), spec.clone()]);
                target.finish(a)
            };
            let out = Command::new(ssh)
                .args(ctl_args("forward")?)
                .stdin(Stdio::null())
                .output()
                .map_err(|e| e.to_string())?;
            if !out.status.success() {
                let msg = String::from_utf8_lossy(&out.stderr);
                return Err(format!("forward refused: {}", msg.trim()));
            }
            let cancel = ctl_args("cancel")?;
            (
                Carrier::Mux {
                    ssh: ssh.to_string(),
                    ctl,
                    cancel,
                },
                "mux",
            )
        } else {
            let mut a: Vec<String> = vec!["-N".into()]; // no remote command, just the forward
            for o in [
                "BatchMode=yes",
                "ExitOnForwardFailure=yes",
                "ServerAliveInterval=30",
            ] {
                a.push("-o".into());
                a.push(o.into());
            }
            a.extend(target.options("-p", Mux::None)?);
            a.extend([flag.to_string(), spec.clone()]);
            let child = Command::new(ssh)
                .args(target.finish(a)?)
                .stdin(Stdio::null())
                .spawn()
                .map_err(|e| e.to_string())?;
            (Carrier::Child(child), "own")
        };

        let mut map = self.0.lock().unwrap();
        let id = format!("tnl-{stamp}-{tag}-{}", map.len());
        let info = TunnelInfo {
            id: id.clone(),
            kind: req.kind.clone(),
            spec,
            target: dest,
            shared: matches!(carrier, Carrier::Mux { .. }),
        };
        map.insert(
            id,
            Tunnel {
                carrier,
                info: info.clone(),
            },
        );
        Ok(info)
    }

    /// Live tunnels, reaping any whose `ssh` has exited (e.g. a failed forward
    /// with ExitOnForwardFailure) or whose tab has closed.
    pub fn list(&self) -> Vec<TunnelInfo> {
        let mut map = self.0.lock().unwrap();
        map.retain(|_, t| t.alive());
        let mut out: Vec<TunnelInfo> = map.values().map(|t| t.info.clone()).collect();
        out.sort_by(|a, b| a.id.cmp(&b.id));
        out
    }

    pub fn close(&self, id: &str) {
        // Take it out under the lock, tear it down (which may run ssh) outside.
        let t = self.0.lock().unwrap().remove(id);
        drop(t);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(kind: &str, bind: &str, dest: Option<&str>) -> TunnelReq {
        TunnelReq {
            kind: kind.into(),
            bind: bind.into(),
            dest: dest.map(Into::into),
            host: "h".into(),
            user: None,
            port: None,
            legacy: false,
            jump: None,
            via: None,
        }
    }

    #[test]
    fn builds_forward_specs() {
        assert_eq!(
            forward_spec(&req("local", "127.0.0.1:8080", Some("10.0.0.1:80"))).unwrap(),
            ("-L", "127.0.0.1:8080:10.0.0.1:80".to_string())
        );
        assert_eq!(
            forward_spec(&req("remote", "9000", Some("localhost:22")))
                .unwrap()
                .0,
            "-R"
        );
        assert_eq!(
            forward_spec(&req("dynamic", "1080", None)).unwrap(),
            ("-D", "1080".to_string())
        );
    }

    #[test]
    fn rejects_bad_requests() {
        assert!(forward_spec(&req("local", "8080", None)).is_err());
        assert!(forward_spec(&req("local", "", Some("a:1"))).is_err());
        assert!(forward_spec(&req("bogus", "1", Some("a:1"))).is_err());
        assert!(forward_spec(&req("dynamic", "-oProxyCommand=id", None)).is_err());
        assert!(forward_spec(&req("local", "1 -oX=y", Some("a:1"))).is_err());
    }
}
