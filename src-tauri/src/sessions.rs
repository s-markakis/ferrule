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
    /// "local" | "ssh" | "serial" | "tcp"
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
    /// ProxyJump chain (`[user@]host[:port]`, comma-separated).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jump: Option<String>,

    // serial
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baud: Option<u32>,
    /// Serial framing, e.g. "8N1" / "7E1", and flow control
    /// ("none" | "software" | "hardware").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub framing: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flow: Option<String>,

    // tcp ("tcp" kind): raw socket, or telnet when set
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub telnet: bool,

    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub autolog: bool,
    /// "prod" | "lab" | "staging" colour cue.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<String>,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrips_through_toml() {
        let dir = std::env::temp_dir().join(format!("ferrule-sess-{}", std::process::id()));
        let path = dir.join("sessions.toml");
        let items = vec![
            SavedSession {
                name: "core".into(),
                folder: Some("villa".into()),
                kind: "ssh".into(),
                host: Some("10.0.0.1".into()),
                user: Some("admin".into()),
                port: Some(22),
                legacy: true,
                autolog: true,
                jump: Some("ops@bastion".into()),
                env: Some("prod".into()),
                ..Default::default()
            },
            SavedSession {
                name: "con".into(),
                kind: "serial".into(),
                path: Some("/dev/cu.usb".into()),
                baud: Some(9600),
                ..Default::default()
            },
        ];
        save(&path, &items).unwrap();
        let back = load(&path).unwrap();
        assert_eq!(back.len(), 2);
        assert_eq!(back[0].folder.as_deref(), Some("villa"));
        assert!(back[0].legacy && back[0].autolog);
        assert_eq!(back[0].jump.as_deref(), Some("ops@bastion"));
        assert_eq!(back[0].env.as_deref(), Some("prod"));
        assert!(back[1].jump.is_none() && back[1].env.is_none());
        assert_eq!(back[1].baud, Some(9600));
        assert!(!back[1].legacy && !back[1].autolog && back[1].folder.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_file_loads_empty() {
        let p = std::env::temp_dir().join("ferrule-sess-absent-zzz.toml");
        let _ = std::fs::remove_file(&p);
        assert!(load(&p).unwrap().is_empty());
    }
}
