//! Scheduled config backups, through router-backup-orchestrator (`rbo`).
//!
//! rbo owns the credentials, the schedule and the encrypted snapshots. ferrule
//! reads its two JSON files to show where the fleet stands, and runs the
//! `router-backup` command for anything that acts: a backup, a schedule, a diff.
//! The encrypted password fields in the inventory are never deserialised.

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// How rbo marks a key wrapped with a passphrase.
const PROTECTED: &[u8] = b"RBOK";

/// Enough history to find the last change; a fleet on `hourly` has thousands.
const MAX_ATTEMPTS: usize = 500;

#[derive(Deserialize)]
struct Router {
    host: String,
    device_type: String,
    #[serde(default)]
    schedule: String,
    #[serde(default)]
    site: String,
}

#[derive(Deserialize)]
struct Entry {
    backup_id: String,
    timestamp: String,
    status: String,
    #[serde(default)]
    sha256: String,
    #[serde(default)]
    error: String,
    #[serde(default)]
    filename: String,
}

#[derive(Serialize)]
pub struct Attempt {
    pub id: String,
    pub at: String,
    pub ok: bool,
    pub sha: String,
    /// The snapshot is still on disk (rbo prunes old ones).
    pub stored: bool,
    pub error: String,
}

#[derive(Serialize)]
pub struct Device {
    pub name: String,
    pub host: String,
    pub kind: String,
    pub site: String,
    pub schedule: String,
    /// Oldest first.
    pub attempts: Vec<Attempt>,
}

/// `$RBO_HOME`, or rbo's default.
pub fn root() -> Option<PathBuf> {
    match std::env::var_os("RBO_HOME") {
        Some(r) if !r.is_empty() => Some(PathBuf::from(r)),
        _ => {
            let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
            Some(PathBuf::from(home).join(".router-backup"))
        }
    }
}

/// A router name is a directory name and a command argument, so it must not be
/// able to act as a path or as an option.
fn plain_name(s: &str) -> bool {
    !s.is_empty()
        && !s.starts_with(['-', '.'])
        && !s.contains(['/', '\\'])
        && !s.contains(char::is_control)
}

/// Every router rbo knows, with its history. No inventory yet is an empty fleet;
/// one that can't be read is an error, not an empty fleet.
pub fn fleet(root: &Path) -> Result<Vec<Device>> {
    let inv = root.join("inventory.json");
    if !inv.exists() {
        return Ok(Vec::new());
    }
    let routers: BTreeMap<String, Router> = read_json(&inv)?;
    routers
        .into_iter()
        .filter(|(name, _)| plain_name(name))
        .map(|(name, r)| {
            let dir = root.join("backups").join(&name);
            let hist = dir.join("history.json");
            let mut entries: Vec<Entry> = if hist.exists() {
                read_json(&hist)?
            } else {
                Vec::new()
            };
            let attempts = entries
                .split_off(entries.len().saturating_sub(MAX_ATTEMPTS))
                .into_iter()
                .map(|e| Attempt {
                    ok: e.status == "ok",
                    stored: plain_name(&e.filename) && dir.join(&e.filename).is_file(),
                    id: e.backup_id,
                    at: e.timestamp,
                    sha: e.sha256,
                    error: e.error,
                })
                .collect();
            Ok(Device {
                name,
                host: r.host,
                kind: r.device_type,
                site: r.site,
                schedule: r.schedule,
                attempts,
            })
        })
        .collect()
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Result<T> {
    let text = std::fs::read_to_string(path).with_context(|| path.display().to_string())?;
    serde_json::from_str(&text).with_context(|| path.display().to_string())
}

/// True when rbo will want a passphrase. It would ask on a terminal, and a
/// window has none, so ferrule has to ask first.
pub fn needs_passphrase(root: &Path) -> bool {
    std::fs::read(root.join("key.bin")).is_ok_and(|k| k.starts_with(PROTECTED))
}

/// The `router-backup` command: the one the operator chose, else the usual places.
pub fn find(chosen: Option<&str>) -> Option<PathBuf> {
    if let Some(c) = chosen {
        return Some(PathBuf::from(c)).filter(|p| p.is_file());
    }
    let exe = if cfg!(windows) {
        "router-backup.exe"
    } else {
        "router-backup"
    };
    let home = std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/bin"));
    home.into_iter()
        .chain(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from))
        .map(|d| d.join(exe))
        .find(|p| p.is_file())
}

/// What to ask rbo for.
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum Action {
    Backup,
    Schedule { when: String },
    Diff { from: String, to: String },
}

fn args(name: &str, action: &Action) -> Result<Vec<String>> {
    if !plain_name(name) {
        bail!("invalid device name");
    }
    let v = |a: &[&str]| a.iter().map(|s| s.to_string()).collect();
    Ok(match action {
        Action::Backup => v(&["backup", name]),
        Action::Schedule { when } => {
            if !["off", "hourly", "daily", "weekly"].contains(&when.as_str()) {
                bail!("unknown schedule");
            }
            v(&["schedule", name, when])
        }
        Action::Diff { from, to } => {
            if !plain_name(from) || !plain_name(to) {
                bail!("invalid backup id");
            }
            v(&["diff", name, from, to])
        }
    })
}

/// The message of a Python error line, without the exception's class name.
fn reason(line: &str) -> &str {
    let line = line.trim();
    match line.split_once(": ") {
        Some((class, msg)) if class.contains('.') && !class.contains(' ') => msg,
        _ => line,
    }
}

/// Run rbo and return what it printed. The passphrase goes in the environment
/// because that is the only non-interactive way rbo takes it.
pub fn run(
    bin: &Path,
    root: &Path,
    name: &str,
    action: &Action,
    pass: Option<&str>,
) -> Result<String> {
    let mut cmd = Command::new(bin);
    cmd.args(args(name, action)?)
        .env("RBO_HOME", root)
        .env("PYTHONIOENCODING", "utf-8")
        .stdin(Stdio::null());
    if let Some(p) = pass {
        cmd.env("RBO_PASSPHRASE", p);
    }
    let out = cmd.output().with_context(|| bin.display().to_string())?;
    if !out.status.success() {
        // The last line is the reason; anything above it is progress or a traceback.
        let err = String::from_utf8_lossy(&out.stderr);
        let why = err.lines().rev().find(|l| !l.trim().is_empty());
        return Err(anyhow!("{}", reason(why.unwrap_or("router-backup failed"))));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Whether `router-backup scheduler` is running; without it a schedule does
/// nothing. None where there is no way to tell.
pub fn scheduler_running() -> Option<bool> {
    if cfg!(windows) {
        return None;
    }
    let st = Command::new("pgrep")
        .args(["-f", "router-backup scheduler"])
        .stdout(Stdio::null())
        .status()
        .ok()?;
    match st.code() {
        Some(0) => Some(true),
        Some(1) => Some(false),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Tmp(PathBuf);
    impl Tmp {
        fn new(n: &str) -> Tmp {
            let d = std::env::temp_dir().join(format!("ferrule-rbo-{n}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&d);
            std::fs::create_dir_all(d.join("backups/gw")).unwrap();
            Tmp(d)
        }
        fn put(&self, f: &str, s: &str) {
            std::fs::write(self.0.join(f), s).unwrap();
        }
    }
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    // As rbo 0.1.0 writes them.
    const INV: &str = r#"{"gw":{"name":"gw","host":"192.0.2.1","device_type":"mikrotik","username":"backup","password_enc":"c0ffee","port":22,"schedule":"0 3 * * *","site":"lab","key_path":"","enable_password_enc":"","host_key":"","added_at":"","last_backup_at":"","last_backup_status":""}}"#;
    const HIST: &str = r#"[
      {"backup_id":"20261220-030000-aaaaaa","timestamp":"2026-12-20T03:00:00Z","status":"ok","size_bytes":9,"sha256":"a1","duration_s":1.0,"error":"","filename":"20261220-030000-aaaaaa.cfg.enc","changed":true},
      {"backup_id":"20261221-030000-bbbbbb","timestamp":"2026-12-21T03:00:00Z","status":"failed","size_bytes":0,"sha256":"","duration_s":1.0,"error":"timed out","filename":"","changed":true}]"#;

    #[test]
    fn reads_the_fleet_without_its_secrets() {
        let t = Tmp::new("fleet");
        assert!(fleet(&t.0).unwrap().is_empty(), "no inventory yet");
        t.put("inventory.json", INV);
        assert!(
            fleet(&t.0).unwrap()[0].attempts.is_empty(),
            "no history yet"
        );
        t.put("backups/gw/history.json", HIST);
        t.put("backups/gw/20261220-030000-aaaaaa.cfg.enc", "x");
        let f = fleet(&t.0).unwrap();
        let (d, a) = (&f[0], &f[0].attempts);
        assert_eq!(
            (d.name.as_str(), d.host.as_str(), d.schedule.as_str()),
            ("gw", "192.0.2.1", "0 3 * * *")
        );
        assert_eq!(
            (a[0].ok, a[0].stored, a[0].sha.as_str()),
            (true, true, "a1")
        );
        assert_eq!(
            (a[1].ok, a[1].stored, a[1].error.as_str()),
            (false, false, "timed out")
        );
        assert!(!serde_json::to_string(&f).unwrap().contains("c0ffee"));
    }

    #[test]
    fn a_damaged_file_is_an_error_not_an_empty_fleet() {
        let t = Tmp::new("bad");
        t.put("inventory.json", "{");
        assert!(fleet(&t.0).is_err());
        t.put("inventory.json", INV);
        t.put("backups/gw/history.json", "[{]");
        assert!(fleet(&t.0).is_err());
    }

    #[test]
    fn names_from_the_inventory_cannot_be_paths_or_options() {
        let t = Tmp::new("names");
        t.put(
            "inventory.json",
            &INV.replace("{\"gw\":", "{\"../../etc\":"),
        );
        assert!(fleet(&t.0).unwrap().is_empty());
        for bad in ["", "--help", "../x", "a/b", ".", "a\nb"] {
            assert!(args(bad, &Action::Backup).is_err(), "{bad:?}");
        }
        assert_eq!(args("gw", &Action::Backup).unwrap(), ["backup", "gw"]);
        let diff = |f: &str| {
            args(
                "gw",
                &Action::Diff {
                    from: f.into(),
                    to: "2".into(),
                },
            )
        };
        assert_eq!(diff("1").unwrap(), ["diff", "gw", "1", "2"]);
        assert!(diff("../../key.bin").is_err() && diff("-h").is_err());
        let sched = |w: &str| args("gw", &Action::Schedule { when: w.into() });
        assert!(sched("daily").is_ok() && sched("* * * * *").is_err());
    }

    #[test]
    fn knows_a_protected_key() {
        let t = Tmp::new("key");
        assert!(!needs_passphrase(&t.0), "no key");
        t.put("key.bin", "0123456789abcdef0123456789abcdef");
        assert!(!needs_passphrase(&t.0));
        t.put("key.bin", "RBOKsalt and wrapped key");
        assert!(needs_passphrase(&t.0));
    }

    #[test]
    fn a_chosen_command_that_is_gone_is_not_replaced_by_another() {
        assert!(find(Some("/nonexistent/router-backup")).is_none());
    }

    #[test]
    fn shows_the_message_not_the_exception() {
        assert_eq!(
            reason("rbo.crypto.CryptoError: Wrong passphrase"),
            "Wrong passphrase"
        );
        assert_eq!(
            reason("FAILED after 3s: timed out"),
            "FAILED after 3s: timed out"
        );
        assert_eq!(reason("error: no key "), "error: no key");
    }

    #[cfg(unix)]
    #[test]
    fn runs_the_command_and_reports_its_last_word() {
        use std::os::unix::fs::PermissionsExt;
        let t = Tmp::new("run");
        t.put("rb", "#!/bin/sh\n[ \"$RBO_PASSPHRASE\" = pw ] && { echo \"$RBO_HOME|$*\"; exit 0; }\necho noise >&2; echo 'error: no key' >&2; echo >&2; exit 1\n");
        let bin = t.0.join("rb");
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let ok = run(&bin, &t.0, "gw", &Action::Backup, Some("pw")).unwrap();
        assert_eq!(ok.trim(), format!("{}|backup gw", t.0.display()));
        let e = run(&bin, &t.0, "gw", &Action::Backup, None).unwrap_err();
        assert_eq!(e.to_string(), "error: no key");
    }
}
