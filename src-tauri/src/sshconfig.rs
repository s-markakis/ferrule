//! Import host aliases from `~/.ssh/config` into the session tree.
//!
//! Only the alias is taken. The saved session connects to the *alias*, so
//! OpenSSH itself applies HostName, User, Port, ProxyJump, IdentityFile and
//! everything else from the file — ferrule doesn't re-implement ssh_config.

use crate::sessions::SavedSession;
use crate::sshargs::check_host;

/// Concrete host aliases in an ssh_config, in file order, de-duplicated.
/// Patterns (`*`, `?`, `!`) are not hosts you can connect to and are skipped,
/// as is anything that would not be accepted as a host on the command line.
pub fn aliases(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        // `Keyword value` or `Keyword=value`, keyword case-insensitive.
        let (key, rest) = match line.split_once(|c: char| c.is_whitespace() || c == '=') {
            Some((k, r)) => (
                k,
                r.trim_start_matches(|c: char| c.is_whitespace() || c == '='),
            ),
            None => continue,
        };
        if !key.eq_ignore_ascii_case("host") {
            continue;
        }
        for alias in rest.split_whitespace() {
            let alias = alias.trim_matches('"');
            if alias.contains(['*', '?', '!']) || check_host(alias).is_err() {
                continue;
            }
            if !out.iter().any(|a| a == alias) {
                out.push(alias.to_string());
            }
        }
    }
    out
}

pub fn to_sessions(text: &str) -> Vec<SavedSession> {
    aliases(text)
        .into_iter()
        .map(|alias| SavedSession {
            name: alias.clone(),
            folder: Some("ssh_config".into()),
            kind: "ssh".into(),
            host: Some(alias),
            ..Default::default()
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_concrete_aliases_only() {
        let cfg = "\
# comment
Host core-sw edge-rtr
    HostName 10.0.0.1
    User admin
host=bastion
  ProxyJump none
Host *
  ServerAliveInterval 30
Host *.lab !prod-* web?
Host \"quoted\" core-sw
Match host foo
HostName notahost
Host -oProxyCommand=id
";
        assert_eq!(aliases(cfg), ["core-sw", "edge-rtr", "bastion", "quoted"]);
    }

    #[test]
    fn sessions_connect_to_the_alias() {
        let s = to_sessions("Host villa\n  HostName 192.168.88.1\n  Port 2222\n");
        assert_eq!(s.len(), 1);
        assert_eq!(s[0].host.as_deref(), Some("villa"));
        assert_eq!(s[0].folder.as_deref(), Some("ssh_config"));
        assert!(
            s[0].port.is_none() && s[0].user.is_none(),
            "ssh applies its own config"
        );
    }
}
