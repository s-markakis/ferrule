//! SFTP operations via the system `sftp` binary in batch mode.
//!
//! Consistent with the SSH transport: we shell out to OpenSSH's `sftp`, so it
//! inherits keys, ssh-agent, known_hosts, ProxyJump and ssh_config. `BatchMode=
//! yes` means it never prompts — it uses key/agent auth and fails fast
//! otherwise, rather than hanging on a password prompt with no tty.
//!
//! Each operation is a one-shot `sftp -b -` with the batch on stdin; we track
//! the remote path on the frontend and pass it explicitly, so there's no
//! stateful session to manage.

use anyhow::{bail, Result};
use serde::Serialize;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

#[derive(Serialize)]
pub struct Entry {
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
}

fn sftp_path() -> String {
    for p in ["/usr/bin/sftp", "/opt/homebrew/bin/sftp", "/usr/local/bin/sftp"] {
        if Path::new(p).exists() {
            return p.into();
        }
    }
    "sftp".into()
}

fn base_args(host: &str, port: Option<u16>, user: Option<&str>, legacy: bool) -> Vec<String> {
    let mut a: Vec<String> = vec!["-b".into(), "-".into()]; // batch from stdin
    if let Some(p) = port {
        if p != 22 {
            a.push("-P".into());
            a.push(p.to_string());
        }
    }
    // Never prompt (no tty here); TOFU-add unknown host keys so a first SFTP
    // after a terminal connect works, but still refuse a *changed* key.
    a.push("-o".into());
    a.push("BatchMode=yes".into());
    a.push("-o".into());
    a.push("StrictHostKeyChecking=accept-new".into());
    if legacy {
        for o in crate::LEGACY_SSH_OPTS {
            a.push("-o".into());
            a.push((*o).to_string());
        }
    }
    a.push(match user {
        Some(u) if !u.trim().is_empty() => format!("{}@{}", u.trim(), host),
        _ => host.to_string(),
    });
    a
}

fn run_sftp(args: &[String], batch: &str) -> Result<String> {
    let mut child = Command::new(sftp_path())
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    {
        let mut stdin = child.stdin.take().expect("piped stdin");
        stdin.write_all(batch.as_bytes())?;
    }
    let out = child.wait_with_output()?;
    if !out.status.success() {
        bail!("{}", String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

// Strip embedded quotes so a crafted name/path can't break out of the batch
// command's quoting.
fn q(s: &str) -> String {
    s.replace(['"', '\n', '\r'], "")
}

/// Parse `ls -l` output. We only trust the two stable columns — the mode string
/// (field 0) and size (field 4) — and take everything from field 8 as the name.
fn parse_ls(out: &str) -> Vec<Entry> {
    let mut entries = Vec::new();
    for line in out.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 9 {
            continue;
        }
        let mode = parts[0];
        if mode.len() < 10 || !"-dlbcps".contains(&mode[0..1]) {
            continue; // not an ls -l row (e.g. an echoed command)
        }
        let mut name = parts[8..].join(" ");
        if let Some(i) = name.find(" -> ") {
            name.truncate(i); // drop symlink target
        }
        if name == "." || name == ".." {
            continue;
        }
        entries.push(Entry {
            name,
            is_dir: mode.starts_with('d'),
            size: parts[4].parse().unwrap_or(0),
        });
    }
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.cmp(&b.name)));
    entries
}

pub fn list(host: &str, port: Option<u16>, user: Option<&str>, legacy: bool, path: &str) -> Result<Vec<Entry>> {
    let out = run_sftp(&base_args(host, port, user, legacy), &format!("ls -l \"{}\"\n", q(path)))?;
    Ok(parse_ls(&out))
}

pub fn get(host: &str, port: Option<u16>, user: Option<&str>, legacy: bool, remote: &str, local: &str) -> Result<()> {
    run_sftp(
        &base_args(host, port, user, legacy),
        &format!("get \"{}\" \"{}\"\n", q(remote), q(local)),
    )?;
    Ok(())
}

pub fn put(host: &str, port: Option<u16>, user: Option<&str>, legacy: bool, local: &str, remote: &str) -> Result<()> {
    run_sftp(
        &base_args(host, port, user, legacy),
        &format!("put \"{}\" \"{}\"\n", q(local), q(remote)),
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ls_long_format() {
        let out = "drwxr-xr-x    2 user group     4096 Jan  1 12:00 configs\n\
                   -rw-r--r--    1 user group     1234 Jan  1 12:00 startup.cfg\n\
                   lrwxr-xr-x    1 user group       10 Jan  1 12:00 link -> /etc/target\n\
                   -rw-r--r--    1 user group      100 Jan  1 12:00 a file.txt\n\
                   total 8\n";
        let e = parse_ls(out);
        assert_eq!(e.len(), 4, "4 real entries, noise skipped");
        // dirs sort first
        assert!(e[0].is_dir && e[0].name == "configs");
        let startup = e.iter().find(|x| x.name == "startup.cfg").unwrap();
        assert_eq!(startup.size, 1234);
        assert!(!startup.is_dir);
        // symlink target stripped, name kept
        assert!(e.iter().any(|x| x.name == "link"));
        // filename with a space preserved
        assert!(e.iter().any(|x| x.name == "a file.txt"));
    }

    #[test]
    fn skips_dotdirs_and_command_echo() {
        let out = "drwxr-xr-x 2 u g 4096 Jan 1 00:00 .\n\
                   drwxr-xr-x 2 u g 4096 Jan 1 00:00 ..\n\
                   sftp> ls -l\n";
        assert_eq!(parse_ls(out).len(), 0);
    }

    #[test]
    fn q_strips_quoting_breakers() {
        assert_eq!(q("a\"b\nc"), "abc");
    }
}
