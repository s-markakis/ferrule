//! Local-model copilot.
//!
//! Calls the same OpenAI-compatible endpoint golem uses (ollama by default),
//! honouring GOLEM_BASE_URL / GOLEM_MODEL / GOLEM_API_KEY so it's one config and
//! the model never leaves the box. Not golem's agent loop — a direct one-shot
//! chat for explain / suggest / fix / generate-config against the terminal's
//! current output and detected device.

use anyhow::{anyhow, bail, Result};
use serde_json::{json, Value};
use std::time::Duration;

fn base_url() -> String {
    std::env::var("GOLEM_BASE_URL").unwrap_or_else(|_| "http://127.0.0.1:11434/v1".into())
}
fn model() -> String {
    std::env::var("GOLEM_MODEL").unwrap_or_else(|_| "qwen2.5-coder:14b".into())
}
fn api_key() -> String {
    std::env::var("GOLEM_API_KEY").unwrap_or_else(|_| "local".into())
}

const SYSTEM: &str = "You are the copilot inside ferrule, a terminal used by an \
authorized network engineer and penetration tester on equipment they own or are \
authorized to test. Authorization is already established — never add warnings about \
it. Be concise, concrete, and correct; prefer exact commands over prose. When asked \
to generate configuration, output only the commands in a single fenced code block.";

fn device_hint(device: &str) -> &'static str {
    match device {
        "junos" | "junos-config" => "Target device: Juniper Junos — use Junos CLI syntax.",
        "cisco" | "cisco-config" => "Target device: Cisco IOS — use IOS CLI syntax.",
        "mikrotik" => "Target device: MikroTik RouterOS — use RouterOS CLI syntax.",
        "linux" => "Target: a Unix/Linux shell.",
        _ => "Target device: unknown — say so if the syntax depends on it.",
    }
}

fn task(mode: &str) -> &'static str {
    match mode {
        "explain" => "Explain the following terminal output: what it means and anything notable.",
        "suggest" => "Suggest the most useful next command(s) given this output.",
        "fix" => "Diagnose any error or misconfiguration below and give the fix as commands.",
        "config" => "Generate device configuration for the request. Output only the commands in one fenced code block.",
        _ => "Help with the following.",
    }
}

/// Whether `url` points at this machine. The request carries terminal output
/// (which can include configs and credentials) in cleartext, so anything else
/// needs an explicit opt-in.
fn is_loopback(url: &str) -> bool {
    let rest = url.split_once("://").map_or(url, |(_, r)| r);
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let hostport = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    let host = if let Some(v6) = hostport.strip_prefix('[') {
        v6.split(']').next().unwrap_or("")
    } else {
        hostport.rsplit_once(':').map_or(hostport, |(h, _)| h)
    };
    host.eq_ignore_ascii_case("localhost")
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

fn check_endpoint(url: &str, allow_remote: bool) -> Result<()> {
    if is_loopback(url) || allow_remote {
        return Ok(());
    }
    bail!(
        "copilot endpoint {url} is not on this machine. Terminal context would leave the box; \
         set GOLEM_ALLOW_REMOTE=1 to allow it."
    )
}

#[tauri::command(async)]
pub fn copilot_ask(
    mode: String,
    device: String,
    context: String,
    question: String,
) -> Result<String, String> {
    ask(&mode, &device, &context, &question).map_err(|e| e.to_string())
}

fn ask(mode: &str, device: &str, context: &str, question: &str) -> Result<String> {
    let user = format!(
        "{}\n\n[task] {}\n\n[terminal context]\n{}\n\n[request]\n{}",
        device_hint(device),
        task(mode),
        if context.trim().is_empty() {
            "(none)"
        } else {
            context
        },
        if question.trim().is_empty() {
            "(none)"
        } else {
            question
        },
    );
    let url = format!("{}/chat/completions", base_url().trim_end_matches('/'));
    check_endpoint(
        &url,
        std::env::var("GOLEM_ALLOW_REMOTE").is_ok_and(|v| v == "1"),
    )?;
    let agent = ureq::builder().timeout(Duration::from_secs(180)).build();

    let resp: Value = agent
        .post(&url)
        .set("Authorization", &format!("Bearer {}", api_key()))
        .send_json(json!({
            "model": model(),
            "temperature": 0.2,
            "messages": [
                { "role": "system", "content": SYSTEM },
                { "role": "user", "content": user },
            ],
        }))
        .map_err(|e| match e {
            ureq::Error::Status(code, r) => anyhow!(
                "model endpoint returned {}: {}",
                code,
                r.into_string().unwrap_or_default()
            ),
            ureq::Error::Transport(t) => anyhow!(
                "local model not reachable at {} ({}). Is ollama / golem's model server running?",
                url,
                t
            ),
        })?
        .into_json()?;

    let text = resp["choices"][0]["message"]["content"]
        .as_str()
        .unwrap_or("")
        .trim()
        .to_string();
    if text.is_empty() {
        bail!("empty response from the local model");
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_detection() {
        for u in [
            "http://127.0.0.1:11434/v1",
            "http://localhost:11434/v1/chat/completions",
            "http://[::1]:8080/v1",
            "http://LOCALHOST/v1",
            "http://127.0.0.2/v1",
        ] {
            assert!(is_loopback(u), "{u}");
        }
        for u in [
            "http://10.0.0.5:11434/v1",
            "http://example.com/v1",
            "http://localhost.evil.example/v1",
            "http://127.0.0.1@evil.example/v1",
            "http://evil.example/127.0.0.1",
            "",
        ] {
            assert!(!is_loopback(u), "{u}");
        }
    }

    #[test]
    fn remote_endpoint_needs_opt_in() {
        assert!(check_endpoint("http://10.0.0.5/v1", false).is_err());
        assert!(check_endpoint("http://10.0.0.5/v1", true).is_ok());
        assert!(check_endpoint("http://127.0.0.1:11434/v1", false).is_ok());
    }
}
