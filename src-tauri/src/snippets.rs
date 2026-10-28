//! Saved command snippets, optionally scoped to a device type. Persisted as
//! TOML (`[[snippet]]`) in the app config dir, same shape as the session tree.

use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Snippet {
    pub name: String,
    /// "cisco" | "mikrotik" | "linux", or None for any device.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
    pub body: String,
}

#[derive(Serialize, Deserialize, Default)]
struct Store {
    #[serde(default, rename = "snippet")]
    snippets: Vec<Snippet>,
}

pub fn load(path: &Path) -> Result<Vec<Snippet>> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let store: Store = toml::from_str(&std::fs::read_to_string(path)?)?;
    Ok(store.snippets)
}

pub fn save(path: &Path, snippets: &[Snippet]) -> Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let store = Store {
        snippets: snippets.to_vec(),
    };
    std::fs::write(path, toml::to_string_pretty(&store)?)?;
    Ok(())
}
