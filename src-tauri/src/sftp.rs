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

use crate::sshargs::{Mux, Target};
use anyhow::{anyhow, bail, Result};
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
    #[cfg(windows)]
    {
        let p = r"C:\Windows\System32\OpenSSH\sftp.exe";
        if Path::new(p).exists() {
            return p.into();
        }
        "sftp.exe".into()
    }
    #[cfg(not(windows))]
    {
        for p in [
            "/usr/bin/sftp",
            "/opt/homebrew/bin/sftp",
            "/usr/local/bin/sftp",
        ] {
            if Path::new(p).exists() {
                return p.into();
            }
        }
        "sftp".into()
    }
}

/// Where to connect, and which tab's authenticated connection to ride.
pub struct Conn<'a> {
    pub target: Target<'a>,
    /// The tab's control socket. When it is live, sftp multiplexes over the
    /// terminal's connection — no second authentication, so password-only and
    /// jump-host sessions work. When it isn't, sftp connects on its own.
    pub ctl: Option<&'a Path>,
}

fn base_args(c: &Conn) -> Result<Vec<String>> {
    let mut a: Vec<String> = vec!["-b".into(), "-".into()]; // batch from stdin
                                                            // Never prompt (no tty here); TOFU-add unknown host keys so a first SFTP
                                                            // after a terminal connect works, but still refuse a *changed* key.
    for o in ["BatchMode=yes", "StrictHostKeyChecking=accept-new"] {
        a.push("-o".into());
        a.push(o.into());
    }
    let mux = c.ctl.map_or(Mux::None, Mux::Client);
    a.extend(c.target.options("-P", mux).map_err(|e| anyhow!(e))?);
    c.target.finish(a).map_err(|e| anyhow!(e))
}

const UTF8_LOCALE: &str = if cfg!(target_os = "macos") {
    "en_US.UTF-8"
} else {
    "C.UTF-8"
};

fn run_sftp(args: &[String], batch: &str) -> Result<String> {
    let mut child = Command::new(sftp_path())
        .args(args)
        // An app started from the Finder has no locale, and in the C locale sftp
        // prints non-ASCII names as octal escapes that no longer name the file.
        .env("LC_ALL", UTF8_LOCALE)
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
        bail!("{}", String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Quote a path as one argument of an sftp batch command. Inside double quotes
/// sftp honours backslash escapes, so `"` and `\` are escaped rather than
/// dropped — a file really named `a"b` stays reachable. A line break would end
/// the batch command and start another, so it is refused outright; a leading
/// `-` would be read as a flag by `ls`/`get`/`put`, so it is anchored with `./`.
fn q(s: &str) -> Result<String> {
    if s.contains(['\n', '\r', '\0']) {
        bail!("path contains a line break");
    }
    let esc = s.replace('\\', "\\\\").replace('"', "\\\"");
    Ok(if esc.starts_with('-') {
        format!("\"./{esc}\"")
    } else {
        format!("\"{esc}\"")
    })
}

/// Parse `ls -l` output. We only trust the two stable columns — the mode string
/// (field 0) and size (field 4) — and take the rest of the line after field 7
/// verbatim as the name, so runs of spaces inside a filename survive.
fn parse_ls(out: &str) -> Vec<Entry> {
    let mut entries = Vec::new();
    for line in out.lines() {
        // Byte offsets where each whitespace-separated field starts.
        let mut starts = Vec::new();
        let mut prev_ws = true;
        for (i, ch) in line.char_indices() {
            if !ch.is_whitespace() && prev_ws {
                starts.push(i);
            }
            prev_ws = ch.is_whitespace();
        }
        if starts.len() < 9 {
            continue;
        }
        let field = |n: usize| line[starts[n]..].split_whitespace().next().unwrap_or("");
        let mode = field(0);
        if mode.len() < 10 || !mode.is_char_boundary(1) || !"-dlbcps".contains(&mode[0..1]) {
            continue; // not an ls -l row (e.g. an echoed command)
        }
        let mut name = line[starts[8]..].to_string();
        if mode.starts_with('l') {
            if let Some(i) = name.find(" -> ") {
                name.truncate(i); // drop symlink target
            }
        }
        // A name is one path component. The server chooses it and downloads are
        // saved under it, so one with a slash could land anywhere.
        if name == "." || name == ".." || name.contains('/') {
            continue;
        }
        entries.push(Entry {
            name,
            is_dir: mode.starts_with('d'),
            size: field(4).parse().unwrap_or(0),
        });
    }
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.cmp(&b.name)));
    entries
}

pub fn list(c: &Conn, path: &str) -> Result<Vec<Entry>> {
    // `ls <dir>` would print each entry with the directory in front of it.
    let out = run_sftp(&base_args(c)?, &format!("cd {}\nls -l\n", q(path)?))?;
    Ok(parse_ls(&out))
}

pub fn get(c: &Conn, remote: &str, local: &str) -> Result<()> {
    run_sftp(
        &base_args(c)?,
        &format!("get {} {}\n", q(remote)?, q(local)?),
    )?;
    Ok(())
}

pub fn put(c: &Conn, local: &str, remote: &str) -> Result<()> {
    run_sftp(
        &base_args(c)?,
        &format!("put {} {}\n", q(local)?, q(remote)?),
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
    fn a_server_cannot_name_a_path() {
        let row =
            |n: &str| format!("-rw-r--r--    1 0        0              10 Jan  1 00:00 {n}\n");
        let out: String = ["ok", "../../.ssh/authorized_keys", "/etc/passwd", ".."]
            .map(row)
            .concat();
        let names: Vec<_> = parse_ls(&out).into_iter().map(|e| e.name).collect();
        assert_eq!(names, ["ok"]);
    }

    #[test]
    fn q_escapes_instead_of_dropping() {
        assert_eq!(q("plain/path").unwrap(), "\"plain/path\"");
        assert_eq!(q("a\"b").unwrap(), "\"a\\\"b\"");
        assert_eq!(q("a\\b").unwrap(), "\"a\\\\b\"");
        assert_eq!(q("-rf").unwrap(), "\"./-rf\"");
        assert!(
            q("a\nget /etc/passwd x").is_err(),
            "a line break would inject a batch command"
        );
    }

    #[test]
    fn names_keep_inner_whitespace_and_arrows() {
        let out = "-rw-r--r--    1 u g      100 Jan  1 12:00 two  spaces.txt\n\
                   -rw-r--r--    1 u g      100 Jan  1 12:00 a -> b.txt\n";
        let e = parse_ls(out);
        assert!(e.iter().any(|x| x.name == "two  spaces.txt"));
        assert!(
            e.iter().any(|x| x.name == "a -> b.txt"),
            "only symlinks have a target to strip"
        );
    }

    #[test]
    fn args_end_with_double_dash_destination() {
        let c = Conn {
            target: Target {
                host: "10.0.0.1",
                user: Some("admin"),
                port: Some(2222),
                legacy: false,
                jump: Some("ops@bastion"),
            },
            ctl: Some(Path::new("/tmp/ferrule-501/cabc")),
        };
        let a = base_args(&c).unwrap();
        assert_eq!(&a[a.len() - 2..], ["--", "admin@10.0.0.1"]);
        assert!(a.contains(&"-J".to_string()) && a.contains(&"ControlMaster=no".to_string()));
        let bad = Conn {
            target: Target {
                host: "-oProxyCommand=id",
                user: None,
                port: None,
                legacy: false,
                jump: None,
            },
            ctl: None,
        };
        assert!(base_args(&bad).is_err());
    }
}
