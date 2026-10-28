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

#[tauri::command]
pub fn copilot_ask(mode: String, device: String, context: String, question: String) -> Result<String, String> {
    ask(&mode, &device, &context, &question).map_err(|e| e.to_string())
}

fn ask(mode: &str, device: &str, context: &str, question: &str) -> Result<String> {
    let user = format!(
        "{}\n\n[task] {}\n\n[terminal context]\n{}\n\n[request]\n{}",
        device_hint(device),
        task(mode),
        if context.trim().is_empty() { "(none)" } else { context },
        if question.trim().is_empty() { "(none)" } else { question },
    );
    let url = format!("{}/chat/completions", base_url().trim_end_matches('/'));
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
