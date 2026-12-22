//! "Is there a newer ferrule?" One request to GitHub's public API, made only
//! when the operator asks or has turned the launch check on. Nothing is
//! downloaded or installed: a newer version is only pointed at.
//!
//! The answer is trusted for a version number and nothing else — the page to
//! open is built here, not taken from the response. The system `curl` does the
//! request, so there is no TLS stack to ship.

use anyhow::{bail, Context, Result};
use std::process::{Command, Stdio};

const LATEST: &str = "https://api.github.com/repos/s-markakis/ferrule/releases/latest";
const PAGE: &str = "https://github.com/s-markakis/ferrule/releases/tag/v";

type Version = (u32, u32, u32);

/// `v1.2.3` or `1.2.3`, exactly.
fn parse(tag: &str) -> Option<Version> {
    let mut n = tag.strip_prefix('v').unwrap_or(tag).split('.').map(|p| {
        let digits = !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit());
        digits.then(|| p.parse().ok()).flatten()
    });
    let v = (n.next()??, n.next()??, n.next()??);
    n.next().is_none().then_some(v)
}

fn text((a, b, c): Version) -> String {
    format!("{a}.{b}.{c}")
}

/// The version in a GitHub release answer, if it is newer than `current`.
fn newer(body: &[u8], current: &str) -> Result<Option<String>> {
    let v: serde_json::Value =
        serde_json::from_slice(body).context("unexpected answer from GitHub")?;
    let latest = v["tag_name"]
        .as_str()
        .and_then(parse)
        .context("unexpected answer from GitHub")?;
    let current = parse(current).context("this build has no release version")?;
    Ok((latest > current).then(|| text(latest)))
}

pub fn check() -> Result<Option<String>> {
    let out = Command::new("curl")
        // -q: the operator's ~/.curlrc is not for us.
        .args([
            "-q",
            "-fsS",
            "--proto",
            "=https",
            "--max-time",
            "10",
            "--max-filesize",
            "1000000",
        ])
        .args(["-A", "ferrule", LATEST])
        .stdin(Stdio::null())
        .output()
        .context("curl is not available")?;
    if !out.status.success() {
        bail!(
            "could not reach GitHub: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    newer(&out.stdout, env!("CARGO_PKG_VERSION"))
}

pub fn page(version: &str) -> Result<String> {
    let v = parse(version).context("invalid version")?;
    Ok(format!("{PAGE}{}", text(v)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_versions_as_numbers() {
        let at =
            |tag: &str| newer(format!(r#"{{"tag_name":"{tag}"}}"#).as_bytes(), "0.2.9").unwrap();
        assert_eq!(at("v0.2.10").as_deref(), Some("0.2.10"));
        assert_eq!(at("v1.0.0").as_deref(), Some("1.0.0"));
        assert_eq!(at("v0.2.9"), None);
        assert_eq!(at("v0.2.8"), None);
    }

    #[test]
    fn a_strange_answer_is_an_error_not_up_to_date() {
        for body in [
            "",
            "<html>",
            "{}",
            r#"{"tag_name":7}"#,
            r#"{"tag_name":"nightly"}"#,
            r#"{"tag_name":"v1.2"}"#,
        ] {
            assert!(newer(body.as_bytes(), "0.2.0").is_err(), "{body}");
        }
    }

    #[test]
    fn only_a_version_can_reach_the_url() {
        assert_eq!(
            page("0.3.0").unwrap(),
            "https://github.com/s-markakis/ferrule/releases/tag/v0.3.0"
        );
        for bad in [
            "",
            "0.3",
            "0.3.0/../../x",
            "0.3.0 -a Calculator",
            "+1.0.0",
            "1.0.0.0",
            "99999999999.0.0",
        ] {
            assert!(page(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn this_build_has_a_comparable_version() {
        assert!(parse(env!("CARGO_PKG_VERSION")).is_some());
    }
}
