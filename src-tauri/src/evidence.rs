//! Evidence at rest: session logs, casts and config snapshots.
//!
//! These hold device output — running configs with PSKs and SNMP communities,
//! whatever scrolled past — so they are created owner-only, and can be sealed:
//! when sealing is on, a finished file is encrypted to the vault's **public**
//! key (no passphrase needed to write) and the plaintext removed. Reading a
//! sealed file back needs the vault passphrase.

use crate::vault::run_qsafe;
use anyhow::{bail, Context, Result};
use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use zeroize::Zeroizing;

pub const SEALED_EXT: &str = "qsafe";

/// The vault public key to seal to, or `None` when sealing is off.
static SEAL_TO: Mutex<Option<PathBuf>> = Mutex::new(None);

pub fn set_seal(pubkey: Option<PathBuf>) {
    *SEAL_TO.lock().unwrap() = pubkey;
}

pub fn sealing() -> bool {
    SEAL_TO.lock().unwrap().is_some()
}

/// Create an evidence file readable by the owner only. `append` keeps existing
/// content (logs); otherwise the file is truncated (casts, snapshots).
pub fn create_private(path: &Path, append: bool) -> std::io::Result<File> {
    let mut o = OpenOptions::new();
    o.create(true);
    if append {
        o.append(true);
    } else {
        o.write(true).truncate(true);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    o.open(path)
}

/// Restrict a directory to its owner (no-op off Unix).
pub fn private_dir(dir: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    #[cfg(not(unix))]
    let _ = dir;
}

/// Encrypt `path` to the vault public key and remove the plaintext. Does
/// nothing when sealing is off. The plaintext is removed only after qsafe
/// reports success, so a failure leaves the evidence readable rather than gone.
pub fn seal(path: &Path) -> Result<Option<PathBuf>> {
    let Some(pubkey) = SEAL_TO.lock().unwrap().clone() else {
        return Ok(None);
    };
    if !path.is_file() {
        return Ok(None);
    }
    let mut out = path.as_os_str().to_owned();
    out.push(".");
    out.push(SEALED_EXT);
    let out = PathBuf::from(out);
    run_qsafe(
        &[
            "encrypt",
            "-r",
            &pubkey.to_string_lossy(),
            "--force",
            &path.to_string_lossy(),
            &out.to_string_lossy(),
        ],
        b"",
    )
    .context("sealing evidence failed; plaintext kept")?;
    std::fs::remove_file(path)?;
    Ok(Some(out))
}

/// `seal` off the calling thread — used when a log/cast closes, which can
/// happen on a reader thread or while a session is being dropped.
pub fn seal_in_background(path: PathBuf) {
    if sealing() {
        std::thread::spawn(move || {
            let _ = seal(&path);
        });
    }
}

/// Decrypt a sealed evidence file into memory. Never writes plaintext to disk.
pub fn unseal(path: &Path, key_file: &Path, passphrase: &str) -> Result<Zeroizing<Vec<u8>>> {
    if passphrase.is_empty() {
        bail!("sealed — enter the vault passphrase to view");
    }
    let input = Zeroizing::new(format!("{passphrase}\n").into_bytes());
    Ok(Zeroizing::new(run_qsafe(
        &[
            "decrypt",
            "--key-file",
            &key_file.to_string_lossy(),
            "--passphrase-file",
            "/dev/stdin",
            &path.to_string_lossy(),
            "-",
        ],
        &input,
    )?))
}

pub fn is_sealed(name: &str) -> bool {
    Path::new(name).extension().is_some_and(|e| e == SEALED_EXT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sealed_names() {
        assert!(is_sealed("sw1-1700000000.log.qsafe"));
        assert!(!is_sealed("sw1-1700000000.log"));
    }

    #[cfg(unix)]
    #[test]
    fn evidence_files_are_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let p = std::env::temp_dir().join(format!("ferrule-ev-{}.log", std::process::id()));
        let _ = std::fs::remove_file(&p);
        create_private(&p, true).unwrap();
        let mode = std::fs::metadata(&p).unwrap().permissions().mode() & 0o777;
        std::fs::remove_file(&p).unwrap();
        assert_eq!(mode, 0o600);
    }

    #[test]
    fn seal_is_a_no_op_when_off() {
        assert!(seal(Path::new("/nonexistent/x.log")).unwrap().is_none());
    }
}
