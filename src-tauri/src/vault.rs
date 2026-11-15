//! A qsafe-backed credential vault.
//!
//! ferrule owns a dedicated hybrid PQ keypair (X25519 + ML-KEM-1024) in its
//! config dir. The vault file is encrypted to that public key, so adding or
//! changing a credential re-encrypts with the **public** key alone — no
//! passphrase. The passphrase is needed only once, at unlock, to use the
//! secret key to decrypt the existing vault into memory.
//!
//! Security contract:
//! - Plaintext credentials and the passphrase never touch disk: qsafe reads the
//!   passphrase from `/dev/stdin` and reads/writes plaintext over `-`.
//! - The secret key at rest is passphrase-protected (scrypt + the PQ KDF) — the
//!   whole point of qsafe.
//! - Credentials are keyed by SSH target (`user@host:port`). We only ever hand
//!   a secret to the SSH layer for injection; it's never sent to the frontend.

use anyhow::{bail, Context, Result};
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use zeroize::Zeroizing;

fn qsafe_path() -> String {
    #[cfg(not(windows))]
    for p in [
        "/opt/homebrew/bin/qsafe",
        "/usr/local/bin/qsafe",
        "/usr/bin/qsafe",
    ] {
        if Path::new(p).exists() {
            return p.into();
        }
    }
    // On Windows (and as a fallback elsewhere) rely on PATH. Note: qsafe reads
    // the passphrase from /dev/stdin, so the vault needs a Unix-like qsafe; on
    // Windows it degrades to "unavailable" rather than storing secrets unsafely.
    #[cfg(windows)]
    return "qsafe.exe".into();
    #[cfg(not(windows))]
    "qsafe".into()
}

/// Run qsafe with `input` on its stdin; return stdout on success, else the
/// trimmed stderr as the error. Our payloads are small (passphrase, a few KB of
/// JSON) — well under a pipe buffer — so writing stdin before draining stdout
/// cannot deadlock.
pub(crate) fn run_qsafe(args: &[&str], input: &[u8]) -> Result<Vec<u8>> {
    let mut child = Command::new(qsafe_path())
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("failed to launch qsafe (is it installed?)")?;
    {
        let mut stdin = child.stdin.take().expect("piped stdin");
        stdin.write_all(input)?;
    } // dropping stdin closes it so qsafe sees EOF
    let out = child.wait_with_output()?;
    if !out.status.success() {
        bail!("{}", String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(out.stdout)
}

pub struct Vault {
    key_path: PathBuf,
    pub_path: PathBuf,
    vault_path: PathBuf,
    // Secret values are Zeroizing so they're wiped from memory on lock/drop.
    creds: HashMap<String, Zeroizing<String>>,
    unlocked: bool,
}

impl Vault {
    pub fn new(config_dir: PathBuf) -> Self {
        Self {
            key_path: config_dir.join("vault_key.bin"),
            pub_path: config_dir.join("vault_key.bin.pub"),
            vault_path: config_dir.join("vault.qsafe"),
            creds: HashMap::new(),
            unlocked: false,
        }
    }

    pub fn exists(&self) -> bool {
        self.key_path.exists()
    }

    pub fn is_unlocked(&self) -> bool {
        self.unlocked
    }

    pub fn count(&self) -> usize {
        self.creds.len()
    }

    /// First-time setup: generate the keypair and write an empty vault. Leaves
    /// the vault unlocked (empty) so credentials can be added immediately.
    pub fn init(&mut self, passphrase: &str) -> Result<()> {
        if self.exists() {
            bail!("vault already initialized");
        }
        if let Some(dir) = self.key_path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let key = self.key_path.to_string_lossy().into_owned();
        let input = Zeroizing::new(format!("{passphrase}\n").into_bytes());
        run_qsafe(
            &[
                "keygen",
                "--key-file",
                &key,
                "--passphrase-file",
                "/dev/stdin",
            ],
            &input,
        )
        .context("keygen failed")?;

        self.creds.clear();
        self.unlocked = true;
        self.persist()?;
        Ok(())
    }

    /// Decrypt the vault into memory with `passphrase`. Fails on a bad passphrase
    /// (qsafe exits non-zero).
    pub fn unlock(&mut self, passphrase: &str) -> Result<()> {
        if !self.exists() {
            bail!("no vault yet — create one first");
        }
        if self.vault_path.exists() {
            let key = self.key_path.to_string_lossy().into_owned();
            let vault = self.vault_path.to_string_lossy().into_owned();
            let input = Zeroizing::new(format!("{passphrase}\n").into_bytes());
            let plaintext = Zeroizing::new(run_qsafe(
                &[
                    "decrypt",
                    "--key-file",
                    &key,
                    "--passphrase-file",
                    "/dev/stdin",
                    &vault,
                    "-",
                ],
                &input,
            )?);
            // Fail closed: if this isn't the map we wrote, refuse to unlock.
            // Treating it as "empty" would let the next save overwrite every
            // stored credential with an empty vault.
            self.creds = parse_creds(&plaintext)?;
        } else {
            self.creds.clear();
        }
        self.unlocked = true;
        Ok(())
    }

    pub fn lock(&mut self) {
        self.creds.clear();
        self.unlocked = false;
    }

    pub fn set(&mut self, id: String, secret: String) -> Result<()> {
        if !self.unlocked {
            bail!("vault is locked");
        }
        self.creds.insert(id, Zeroizing::new(secret));
        self.persist()
    }

    pub fn delete(&mut self, id: &str) -> Result<()> {
        if !self.unlocked {
            bail!("vault is locked");
        }
        self.creds.remove(id);
        self.persist()
    }

    /// Credential ids only — never the secrets.
    pub fn ids(&self) -> Vec<String> {
        let mut v: Vec<String> = self.creds.keys().cloned().collect();
        v.sort();
        v
    }

    /// Internal: fetch a secret for injection. Never exposed as a command.
    pub fn get(&self, id: &str) -> Option<Zeroizing<String>> {
        if self.unlocked {
            self.creds.get(id).cloned()
        } else {
            None
        }
    }

    /// The secret key file (passphrase-protected) — for unsealing evidence.
    pub fn key_path(&self) -> &Path {
        &self.key_path
    }

    /// The public key file — what evidence is sealed to.
    pub fn pub_path(&self) -> &Path {
        &self.pub_path
    }

    /// Re-encrypt the in-memory creds to the vault's public key (no passphrase).
    fn persist(&self) -> Result<()> {
        // Serialize through a plain view (Zeroizing has no Serialize impl), then
        // wrap the secret-bearing JSON so it's wiped after encryption.
        let plain: HashMap<&str, &str> = self
            .creds
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        let json = Zeroizing::new(serde_json::to_vec(&plain)?);
        let pubk = self.pub_path.to_string_lossy().into_owned();
        // Encrypt to a sibling and rename over the vault: a crash or a failed
        // encrypt mid-write must leave the previous vault intact.
        let tmp = self.vault_path.with_extension("qsafe.tmp");
        let tmp_s = tmp.to_string_lossy().into_owned();
        if let Err(e) = run_qsafe(&["encrypt", "-r", &pubk, "--force", "-", &tmp_s], &json) {
            let _ = std::fs::remove_file(&tmp);
            return Err(e).context("vault encrypt failed");
        }
        std::fs::rename(&tmp, &self.vault_path).context("replacing the vault failed")?;
        Ok(())
    }
}

fn parse_creds(plaintext: &[u8]) -> Result<HashMap<String, Zeroizing<String>>> {
    let plain: HashMap<String, String> = serde_json::from_slice(plaintext).map_err(|_| {
        anyhow::anyhow!(
            "vault decrypted but its contents are not a credential map — refusing to load it"
        )
    })?;
    Ok(plain
        .into_iter()
        .map(|(k, v)| (k, Zeroizing::new(v)))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    // End-to-end against the real qsafe binary; skipped where it isn't installed
    // (CI). Covers the atomic save and evidence sealing, which only qsafe can prove.
    #[test]
    fn roundtrip_with_real_qsafe() {
        if Command::new(qsafe_path())
            .arg("--version")
            .output()
            .is_err()
        {
            eprintln!("qsafe not installed — skipping");
            return;
        }
        let dir = std::env::temp_dir().join(format!("ferrule-vault-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let mut v = Vault::new(dir.clone());
        v.init("correct horse").unwrap();
        v.set("admin@10.0.0.1:22".into(), "pw1".into()).unwrap();
        v.set("admin@10.0.0.2:22".into(), "pw2".into()).unwrap();
        assert!(
            !dir.join("vault.qsafe.tmp").exists(),
            "temp file renamed away"
        );
        v.lock();
        assert!(v.get("admin@10.0.0.1:22").is_none());

        assert!(v.unlock("wrong").is_err());
        assert!(!v.is_unlocked());
        v.unlock("correct horse").unwrap();
        assert_eq!(v.get("admin@10.0.0.2:22").unwrap().as_str(), "pw2");
        assert_eq!(v.count(), 2);

        // Evidence sealed to the vault key reads back only with the passphrase.
        let log = dir.join("sw1.log");
        std::fs::write(&log, b"snmp-server community s3cret RO\n").unwrap();
        crate::evidence::set_seal(Some(v.pub_path().to_path_buf()));
        let sealed = crate::evidence::seal(&log).unwrap().unwrap();
        crate::evidence::set_seal(None);
        assert!(!log.exists(), "plaintext removed after sealing");
        assert!(crate::evidence::is_sealed(&sealed.to_string_lossy()));
        let raw = std::fs::read(&sealed).unwrap();
        assert!(!raw.windows(6).any(|w| w == b"s3cret"));
        assert!(crate::evidence::unseal(&sealed, v.key_path(), "wrong").is_err());
        let plain = crate::evidence::unseal(&sealed, v.key_path(), "correct horse").unwrap();
        assert_eq!(&plain[..], b"snmp-server community s3cret RO\n");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn creds_parse_or_fail_closed() {
        let ok = parse_creds(br#"{"admin@10.0.0.1:22":"pw"}"#).unwrap();
        assert_eq!(ok["admin@10.0.0.1:22"].as_str(), "pw");
        assert!(parse_creds(b"{}").unwrap().is_empty());
        for bad in [
            &b""[..],
            b"not json",
            b"[1,2]",
            br#"{"a":1}"#,
            b"{\"a\":\"b\"",
        ] {
            assert!(
                parse_creds(bad).is_err(),
                "{:?} must not load as an empty vault",
                String::from_utf8_lossy(bad)
            );
        }
    }
}
