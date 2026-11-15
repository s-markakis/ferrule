//! The one place a connection target becomes `ssh` / `sftp` argv.
//!
//! Host, user and jump strings arrive from the frontend, which loads them from
//! the connect bar, `sessions.toml` and the restored workspace — files that can
//! be imported or hand-edited. Anything that reaches OpenSSH's argv is therefore
//! validated here, and the destination is always placed after `--`, so a value
//! such as `-oProxyCommand=…` can never be parsed as an option.

use std::path::{Path, PathBuf};

/// Legacy SSH algorithm opt-ins for old network gear (old Cisco IOS, old
/// RouterOS) that only offer SHA-1 kex, ssh-rsa host keys, and CBC ciphers.
/// Appended with `+` so they extend — not replace — OpenSSH's modern defaults,
/// and only when the session's `legacy` flag is set.
///
/// NB: `ssh-dss` is deliberately absent. OpenSSH 10.x dropped it entirely, and
/// a single unknown token makes the whole option fatal (`Bad key types`), which
/// would break *every* legacy connect. Any DSA-only host needs an old `ssh`.
pub const LEGACY_SSH_OPTS: &[&str] = &[
    "KexAlgorithms=+diffie-hellman-group14-sha1,diffie-hellman-group1-sha1,diffie-hellman-group-exchange-sha1",
    "HostKeyAlgorithms=+ssh-rsa",
    "PubkeyAcceptedAlgorithms=+ssh-rsa",
    "Ciphers=+aes256-cbc,aes128-cbc,3des-cbc",
    "MACs=+hmac-sha1",
];

/// How a process relates to a tab's multiplexed connection.
pub enum Mux<'a> {
    /// No multiplexing.
    None,
    /// The tab's own ssh: owns the control socket at this path.
    Master(&'a Path),
    /// A helper (sftp, forward control) riding the tab's authenticated
    /// connection. If the socket is absent, OpenSSH connects normally.
    Client(&'a Path),
}

pub struct Target<'a> {
    pub host: &'a str,
    pub user: Option<&'a str>,
    pub port: Option<u16>,
    pub legacy: bool,
    pub jump: Option<&'a str>,
}

fn has_bad_char(s: &str) -> bool {
    s.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// A hostname, IP literal or ssh_config alias. Allowlisted rather than
/// denylisted: nothing outside this set is a plausible host.
pub fn check_host(host: &str) -> Result<&str, String> {
    let h = host.trim();
    if h.is_empty() {
        return Err("host is required".into());
    }
    let ok = h
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '%' | '[' | ']'));
    if !ok || h.starts_with('-') {
        return Err(format!("invalid host: {h:?}"));
    }
    Ok(h)
}

/// A login name. Kept permissive (`DOMAIN\user`, `user@realm` exist) but it may
/// not look like an option or carry whitespace/control characters.
pub fn check_user(user: &str) -> Result<&str, String> {
    let u = user.trim();
    if u.is_empty() || u.starts_with('-') || has_bad_char(u) {
        return Err(format!("invalid user: {u:?}"));
    }
    Ok(u)
}

/// A ProxyJump chain: comma-separated `[user@]host[:port]` hops. It is the
/// value of `-J`, so it cannot become an option itself, but each hop is expanded
/// into a nested ssh command line by OpenSSH — so hold the hosts to the same
/// rules.
pub fn check_jump(jump: &str) -> Result<&str, String> {
    let j = jump.trim();
    if j.is_empty() || has_bad_char(j) {
        return Err(format!("invalid jump host: {j:?}"));
    }
    for hop in j.split(',') {
        let host_part = hop
            .rsplit_once('@')
            .map(|(u, h)| (Some(u), h))
            .unwrap_or((None, hop));
        if let Some(u) = host_part.0 {
            check_user(u).map_err(|_| format!("invalid jump host: {hop:?}"))?;
        }
        check_host(host_part.1).map_err(|_| format!("invalid jump host: {hop:?}"))?;
    }
    Ok(j)
}

/// A `-L`/`-R`/`-D` endpoint (`[addr:]port` or `host:port`).
pub fn check_endpoint(s: &str) -> Result<&str, String> {
    let e = s.trim();
    let ok = !e.is_empty()
        && e.chars().all(|c| {
            c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '[' | ']' | '*' | '/')
        });
    if !ok || e.starts_with('-') {
        return Err(format!("invalid address: {e:?}"));
    }
    Ok(e)
}

impl Target<'_> {
    /// The validated `[user@]host` destination.
    pub fn dest(&self) -> Result<String, String> {
        let host = check_host(self.host)?;
        Ok(match self.user.map(str::trim).filter(|u| !u.is_empty()) {
            Some(u) => format!("{}@{}", check_user(u)?, host),
            None => host.to_string(),
        })
    }

    /// Connection options shared by ssh and sftp (everything except the
    /// destination). `port_flag` is `-p` for ssh and `-P` for sftp.
    pub fn options(&self, port_flag: &str, mux: Mux) -> Result<Vec<String>, String> {
        let mut a: Vec<String> = Vec::new();
        let mut opt = |o: String| {
            a.push("-o".into());
            a.push(o);
        };
        if self.legacy {
            for o in LEGACY_SSH_OPTS {
                opt((*o).to_string());
            }
        }
        match mux {
            Mux::None => {}
            Mux::Master(p) => {
                opt("ControlMaster=yes".into());
                opt(format!("ControlPath={}", p.display()));
            }
            Mux::Client(p) => {
                opt("ControlMaster=no".into());
                opt(format!("ControlPath={}", p.display()));
            }
        }
        if let Some(p) = self.port {
            if p != 22 {
                a.push(port_flag.into());
                a.push(p.to_string());
            }
        }
        if let Some(j) = self.jump.map(str::trim).filter(|j| !j.is_empty()) {
            a.push("-J".into());
            a.push(check_jump(j)?.to_string());
        }
        Ok(a)
    }

    /// Terminate option parsing and append the destination.
    pub fn finish(&self, mut args: Vec<String>) -> Result<Vec<String>, String> {
        args.push("--".into());
        args.push(self.dest()?);
        Ok(args)
    }
}

/// Where a tab's control socket lives, or `None` if multiplexing is
/// unavailable. Unix socket paths are capped near 104 bytes (and OpenSSH
/// appends a temp suffix while binding), so this cannot live under the app
/// config dir; it uses a private per-user directory under `/tmp` instead, and
/// refuses it unless it is a real directory we own with no group/other access.
#[cfg(unix)]
pub fn control_path(tab_id: &str) -> Option<PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt};
    let name: String = tab_id
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(16)
        .collect();
    if name.is_empty() {
        return None;
    }
    let uid = std::fs::metadata(std::env::var_os("HOME")?).ok()?.uid();
    let dir = PathBuf::from(format!("/tmp/ferrule-{uid}"));
    let _ = std::fs::DirBuilder::new().mode(0o700).create(&dir);
    let meta = std::fs::symlink_metadata(&dir).ok()?;
    if !meta.is_dir() || meta.uid() != uid || meta.mode() & 0o077 != 0 {
        return None;
    }
    Some(dir.join(format!("c{name}")))
}

// Win32-OpenSSH has no ControlMaster.
#[cfg(not(unix))]
pub fn control_path(_tab_id: &str) -> Option<PathBuf> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t<'a>(host: &'a str, user: Option<&'a str>, jump: Option<&'a str>) -> Target<'a> {
        Target {
            host,
            user,
            port: Some(2222),
            legacy: false,
            jump,
        }
    }

    #[test]
    fn rejects_option_like_and_malformed_hosts() {
        for bad in [
            "-oProxyCommand=id",
            "-J",
            "a b",
            "a;b",
            "a\nb",
            "$(id)",
            "u@h",
            "",
        ] {
            assert!(check_host(bad).is_err(), "{bad:?} should be rejected");
        }
        for ok in ["10.0.0.1", "sw-core_1.lab", "fe80::1%en0", "[::1]", "alias"] {
            assert!(check_host(ok).is_ok(), "{ok:?} should be accepted");
        }
    }

    #[test]
    fn rejects_bad_users_and_jumps() {
        assert!(check_user("-oFoo").is_err());
        assert!(check_user("a b").is_err());
        assert!(check_user("CORP\\admin").is_ok());
        assert!(check_user("admin@corp.example").is_ok());
        assert!(check_jump("ops@bastion:2222,10.0.0.1").is_ok());
        assert!(check_jump("-oProxyCommand=id").is_err());
        assert!(check_jump("bastion,-oProxyCommand=id").is_err());
        assert!(check_jump("bastion bad").is_err());
    }

    #[test]
    fn destination_always_follows_double_dash() {
        let tg = t("10.0.0.1", Some("admin"), Some("ops@bastion"));
        let args = tg.finish(tg.options("-p", Mux::None).unwrap()).unwrap();
        let n = args.len();
        assert_eq!(&args[n - 2..], ["--", "admin@10.0.0.1"]);
        assert_eq!(&args[..4], ["-p", "2222", "-J", "ops@bastion"]);
    }

    #[test]
    fn hostile_target_never_builds() {
        assert!(t("-oProxyCommand=id", None, None).dest().is_err());
        assert!(t("h", Some("-l root"), None).dest().is_err());
        assert!(t("h", None, Some("-oX=y"))
            .options("-p", Mux::None)
            .is_err());
    }

    #[test]
    fn mux_roles_set_control_options() {
        let p = Path::new("/tmp/ferrule-501/cabc");
        let m = t("h", None, None).options("-P", Mux::Master(p)).unwrap();
        assert!(m.contains(&"ControlMaster=yes".to_string()));
        let c = t("h", None, None).options("-P", Mux::Client(p)).unwrap();
        assert!(c.contains(&"ControlMaster=no".to_string()));
        assert!(c.contains(&"ControlPath=/tmp/ferrule-501/cabc".to_string()));
        assert!(c.contains(&"-P".to_string()));
    }

    #[test]
    fn endpoints() {
        assert!(check_endpoint("127.0.0.1:8080").is_ok());
        assert!(check_endpoint("[::1]:1080").is_ok());
        assert!(check_endpoint("-oFoo").is_err());
        assert!(check_endpoint("a b").is_err());
    }
}
