//! Persisted saved-session tree (the sidebar's contents).
//!
//! Stored as TOML in the app config dir — `[[session]]` tables with an optional
//! `folder` for one level of grouping. Deliberately holds **no secrets**: host,
//! user, port, and serial parameters only. Passwords/keys are the SSH layer's
//! job (interactive) and, later, the qsafe vault (roadmap step 5).

use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct SavedSession {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    /// "local" | "ssh" | "serial"
    pub kind: String,

    // ssh
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub legacy: bool,

    // serial
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baud: Option<u32>,

    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub autolog: bool,
}

#[derive(Serialize, Deserialize, Default)]
struct Store {
    #[serde(default, rename = "session")]
    sessions: Vec<SavedSession>,
}

pub fn load(path: &Path) -> Result<Vec<SavedSession>> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let text = std::fs::read_to_string(path)?;
    let store: Store = toml::from_str(&text)?;
    Ok(store.sessions)
}

pub fn save(path: &Path, sessions: &[SavedSession]) -> Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let store = Store {
        sessions: sessions.to_vec(),
    };
    std::fs::write(path, toml::to_string_pretty(&store)?)?;
    Ok(())
}
