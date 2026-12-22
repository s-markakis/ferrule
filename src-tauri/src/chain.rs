//! Tamper evidence for captured files.
//!
//! Every finished log, recording and snapshot gets a line in `chain.jsonl` that
//! includes the hash of the line before it, so nothing can be altered, removed
//! or slipped in without breaking every later line. Anyone who can write the
//! folder could still rebuild the whole chain, so the operator signs it
//! (ML-DSA-87, through qsafe): a signature fixes everything up to that point.
//!
//! What it doesn't prove: that the clock was right, or that the operator
//! recorded everything. Lines after the last signature are only chained.

use crate::evidence::{create_private, sha256_file, MANIFEST};
use crate::vault::run_qsafe;
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

const CHAIN: &str = "chain.jsonl";
const HEAD: &str = "chain-signed.txt";
const SIG: &str = "chain-signed.txt.sig";
const PUBKEY: &str = "chain-key.pub";
pub const KINDS: [&str; 3] = ["logs", "casts", "configs"];

#[derive(Serialize, Deserialize, Clone)]
struct Link {
    n: u64,
    at: String,
    file: String,
    sha256: String,
    prev: String,
    hash: String,
}

fn hex(d: impl AsRef<[u8]>) -> String {
    d.as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

impl Link {
    fn digest(&self) -> String {
        // JSON of a tuple: unambiguous whatever the file name contains.
        let body = serde_json::to_vec(&(self.n, &self.at, &self.file, &self.sha256, &self.prev));
        hex(Sha256::digest(body.unwrap_or_default()))
    }
}

/// `Err` names the first line that doesn't follow from the one before.
fn parse(text: &str) -> Result<Vec<Link>, u64> {
    let mut links: Vec<Link> = Vec::new();
    for (i, line) in text.lines().enumerate() {
        let n = i as u64 + 1;
        let l: Link = serde_json::from_str(line).map_err(|_| n)?;
        let prev = links.last().map_or("", |p| p.hash.as_str());
        if l.n != n || l.prev != prev || l.hash != l.digest() {
            return Err(n);
        }
        links.push(l);
    }
    Ok(links)
}

/// Add a finished evidence file. `path` is `<root>/<kind>/<name>`.
pub fn append(path: &Path, sha256: &str) -> Result<()> {
    let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else {
        bail!("not an evidence file");
    };
    let (Some(root), Some(kind)) = (dir.parent(), dir.file_name()) else {
        bail!("not an evidence file");
    };
    create_private(&root.join(CHAIN), true)?;
    let mut f = std::fs::OpenOptions::new()
        .read(true)
        .append(true)
        .open(root.join(CHAIN))?;
    // Captures finish on several threads, and two ferrules may be running.
    f.lock()?;
    let mut text = String::new();
    f.seek(SeekFrom::Start(0))?;
    f.read_to_string(&mut text)?;
    // Only the last line matters here; a damaged chain is for verify() to report.
    let last: Option<Link> = text
        .lines()
        .last()
        .and_then(|l| serde_json::from_str(l).ok());
    let mut l = Link {
        n: text.lines().count() as u64 + 1,
        at: crate::textlog::now_iso(),
        file: format!("{}/{}", kind.to_string_lossy(), name.to_string_lossy()),
        sha256: sha256.into(),
        prev: last.map(|p| p.hash).unwrap_or_default(),
        hash: String::new(),
    };
    l.hash = l.digest();
    let mut line = serde_json::to_string(&l)? + "\n";
    if !text.is_empty() && !text.ends_with('\n') {
        line.insert(0, '\n'); // an earlier write was cut short
    }
    f.write_all(line.as_bytes())?;
    Ok(())
}

#[derive(Serialize, Default, Debug)]
pub struct Report {
    pub entries: u64,
    /// The first chain line that was altered, if any.
    pub broken: Option<u64>,
    pub changed: Vec<String>,
    pub missing: Vec<String>,
    /// Files in the evidence folders that the chain doesn't know.
    pub unlisted: Vec<String>,
    /// How many entries the signature covers; none if there is no valid one.
    pub signed: Option<u64>,
    pub signed_at: String,
    /// Why there is no valid signature, when there should be.
    pub signature_error: String,
    pub fingerprint: String,
}

fn head_text(n: u64, hash: &str, at: &str) -> String {
    format!("ferrule evidence chain\nentries: {n}\nlast hash: {hash}\nsigned at: {at}\n")
}

/// `own_key` is this ferrule's public signing key. The copy in the evidence
/// folder is for others: whoever alters the evidence could replace it too.
pub fn verify(root: &Path, own_key: &Path) -> Result<Report> {
    let mut r = Report::default();
    let text = match std::fs::read_to_string(root.join(CHAIN)) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.into()),
    };
    let links = match parse(&text) {
        Ok(l) => l,
        Err(n) => {
            r.broken = Some(n);
            // Keep going with the good part: the files are still worth checking.
            let good: Vec<&str> = text.lines().take(n as usize - 1).collect();
            parse(&good.join("\n")).unwrap_or_default()
        }
    };
    r.entries = links.len() as u64;
    let mut known = HashSet::new();
    for l in &links {
        // Names come from a file others may have written: stay in the folders.
        let ok = l.file.split_once('/').is_some_and(|(k, n)| {
            KINDS.contains(&k) && !n.is_empty() && !n.contains(['/', '\\']) && n != ".."
        });
        if !ok {
            r.changed.push(l.file.clone());
            continue;
        }
        known.insert(l.file.clone());
        match sha256_file(&root.join(&l.file)) {
            Ok(h) if h == l.sha256 => {}
            Ok(_) => r.changed.push(l.file.clone()),
            Err(_) => r.missing.push(l.file.clone()),
        }
    }
    for kind in KINDS {
        for e in std::fs::read_dir(root.join(kind))
            .into_iter()
            .flatten()
            .flatten()
        {
            let name = e.file_name().to_string_lossy().into_owned();
            let file = format!("{kind}/{name}");
            if name != MANIFEST && e.path().is_file() && !known.contains(&file) {
                r.unlisted.push(file);
            }
        }
    }
    r.unlisted.sort();
    if own_key.exists() {
        r.fingerprint = sha256_file(own_key)?;
    }
    if root.join(SIG).exists() || root.join(HEAD).exists() {
        match check_signature(root, own_key, &links) {
            Ok((n, at)) => (r.signed, r.signed_at) = (Some(n), at),
            Err(e) => r.signature_error = format!("{e:#}"),
        }
    }
    Ok(r)
}

fn check_signature(root: &Path, own_key: &Path, links: &[Link]) -> Result<(u64, String)> {
    if !own_key.exists() {
        bail!("this ferrule has no signing key to check it with");
    }
    run_qsafe(
        &[
            "verify-sig",
            "--pub-file",
            &own_key.to_string_lossy(),
            &root.join(HEAD).to_string_lossy(),
            &root.join(SIG).to_string_lossy(),
        ],
        b"",
    )
    .context("not signed with this ferrule's key")?;
    let head = std::fs::read_to_string(root.join(HEAD))?;
    let field = |k: &str| head.lines().find_map(|l| l.strip_prefix(k)).unwrap_or("");
    let n: u64 = field("entries: ")
        .parse()
        .context("damaged signature file")?;
    let at = field("signed at: ").to_string();
    let hash = links
        .get((n as usize).wrapping_sub(1))
        .map(|l| l.hash.as_str());
    if hash != Some(field("last hash: ")) {
        bail!(
            "the chain is not the one that was signed at {at}: entries were removed or rewritten"
        );
    }
    Ok((n, at))
}

/// Sign the chain as it is now, creating the key on first use. Refuses an
/// altered chain, or a signature would vouch for the damage. Changed or missing
/// files are no obstacle: the chain keeps their original hashes.
pub fn sign(root: &Path, key: &Path, passphrase: &str) -> Result<Report> {
    if passphrase.is_empty() {
        bail!("enter a passphrase");
    }
    let public = public_key(key);
    let before = verify(root, &public)?;
    if before.entries == 0 && before.broken.is_none() {
        bail!("nothing to sign yet");
    }
    if before.broken.is_some() || !before.signature_error.is_empty() {
        bail!("not signed: the chain was altered. Verify it to see where");
    }
    let input = Zeroizing::new(format!("{passphrase}\n").into_bytes());
    let key_s = key.to_string_lossy();
    let pass = ["--key-file", &*key_s, "--passphrase-file", "/dev/stdin"];
    if !key.exists() {
        run_qsafe(&[&["sign-keygen"][..], &pass].concat(), &input).context("no signing key")?;
    }
    let links = parse(&std::fs::read_to_string(root.join(CHAIN))?)
        .map_err(|n| anyhow::anyhow!("chain line {n} is damaged"))?;
    let last = links.last().context("nothing to sign yet")?;
    // Written beside the old pair and moved over it, so a wrong passphrase
    // doesn't cost the signature that was there.
    let (head, sig) = (
        root.join("chain-signed.tmp"),
        root.join("chain-signed.tmp.sig"),
    );
    create_private(&head, false)?
        .write_all(head_text(last.n, &last.hash, &crate::textlog::now_iso()).as_bytes())?;
    let (head_s, sig_s) = (head.to_string_lossy(), sig.to_string_lossy());
    let signed = run_qsafe(
        &[&["sign"][..], &pass, &["--force", &*head_s, &*sig_s]].concat(),
        &input,
    );
    if let Err(e) = signed {
        let _ = std::fs::remove_file(&head);
        let _ = std::fs::remove_file(&sig);
        return Err(e);
    }
    std::fs::rename(&head, root.join(HEAD))?;
    std::fs::rename(&sig, root.join(SIG))?;
    std::fs::copy(&public, root.join(PUBKEY))?;
    verify(root, &public)
}

/// qsafe's name for the public half.
pub fn public_key(key: &Path) -> PathBuf {
    let mut p = key.as_os_str().to_owned();
    p.push(".pub");
    p.into()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(PathBuf);
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    /// An evidence folder with three finished files.
    fn evidence(tag: &str) -> Dir {
        let d = std::env::temp_dir().join(format!("ferrule-chain-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        for (k, n) in [
            ("logs", "a.log"),
            ("configs", "b \"x\".txt"),
            ("logs", "c.log"),
        ] {
            std::fs::create_dir_all(d.join(k)).unwrap();
            let f = d.join(k).join(n);
            std::fs::write(&f, n).unwrap();
            crate::evidence::finish(&f).unwrap();
        }
        Dir(d)
    }
    fn check(d: &Dir) -> Report {
        verify(&d.0, &d.0.join("nokey")).unwrap()
    }
    fn edit(d: &Dir, f: impl Fn(Vec<String>) -> Vec<String>) {
        let p = d.0.join(CHAIN);
        let t = std::fs::read_to_string(&p).unwrap();
        let out = f(t.lines().map(String::from).collect());
        std::fs::write(&p, out.join("\n") + "\n").unwrap();
    }

    #[test]
    fn untouched_evidence_checks_out() {
        let r = check(&evidence("ok"));
        assert_eq!((r.entries, r.broken, r.signed), (3, None, None));
        assert!(r.changed.is_empty() && r.missing.is_empty() && r.unlisted.is_empty());
    }

    #[test]
    fn finds_changed_deleted_and_added_files() {
        let d = evidence("files");
        std::fs::write(d.0.join("logs/a.log"), "edited").unwrap();
        std::fs::remove_file(d.0.join("logs/c.log")).unwrap();
        std::fs::write(d.0.join("casts-x"), "").unwrap();
        std::fs::write(d.0.join("logs/new.log"), "x").unwrap();
        let r = check(&d);
        assert_eq!(r.changed, ["logs/a.log"]);
        assert_eq!(r.missing, ["logs/c.log"]);
        assert_eq!(r.unlisted, ["logs/new.log"]);
    }

    #[test]
    fn finds_an_edited_a_removed_and_a_reordered_line() {
        let d = evidence("edit");
        edit(&d, |mut l| {
            l[1] = l[1].replace("configs", "logs");
            l
        });
        assert_eq!(check(&d).broken, Some(2));
        let d = evidence("cut");
        edit(&d, |mut l| {
            l.remove(0);
            l
        });
        assert_eq!(check(&d).broken, Some(1));
        let d = evidence("swap");
        edit(&d, |mut l| {
            l.swap(1, 2);
            l
        });
        assert_eq!(check(&d).broken, Some(2));
    }

    #[test]
    fn a_forged_name_cannot_reach_outside_the_folder() {
        let d = evidence("escape");
        let mut l = Link {
            n: 1,
            at: String::new(),
            file: "logs/../../etc".into(),
            sha256: String::new(),
            prev: String::new(),
            hash: String::new(),
        };
        l.hash = l.digest();
        std::fs::write(d.0.join(CHAIN), serde_json::to_string(&l).unwrap() + "\n").unwrap();
        assert_eq!(check(&d).changed, ["logs/../../etc"]);
    }

    #[test]
    fn captures_finishing_together_keep_the_chain_whole() {
        let d = evidence("threads");
        std::thread::scope(|s| {
            for i in 0..8 {
                let f = d.0.join("logs").join(format!("t{i}.log"));
                s.spawn(move || {
                    std::fs::write(&f, "x").unwrap();
                    crate::evidence::finish(&f).unwrap();
                });
            }
        });
        let r = check(&d);
        assert_eq!((r.entries, r.broken), (11, None));
    }

    #[test]
    fn signatures_with_real_qsafe() {
        if run_qsafe(&["--version"], b"").is_err() {
            eprintln!("qsafe not installed — skipping");
            return;
        }
        let d = evidence("sign");
        let key = d.0.join("sign_key.bin");
        let r = sign(&d.0, &key, "pw").unwrap();
        assert_eq!((r.signed, r.signature_error.as_str()), (Some(3), ""));
        assert_eq!(r.fingerprint.len(), 64);

        // More evidence afterwards: chained, not yet signed.
        let f = d.0.join("logs/later.log");
        std::fs::write(&f, "x").unwrap();
        crate::evidence::finish(&f).unwrap();
        let public = public_key(&key);
        let r = verify(&d.0, &public).unwrap();
        assert_eq!((r.entries, r.signed), (4, Some(3)));

        // A wrong passphrase changes nothing.
        assert!(sign(&d.0, &key, "no").is_err());
        assert_eq!(verify(&d.0, &public).unwrap().signed, Some(3));

        // Cutting signed entries off leaves a valid shorter chain. The
        // signature is what gives it away, and it must not be signed over.
        edit(&d, |l| l[..2].to_vec());
        let r = verify(&d.0, &public).unwrap();
        assert_eq!((r.broken, r.signed), (None, None));
        assert!(r.signature_error.contains("removed or rewritten"));
        assert!(sign(&d.0, &key, "pw").is_err());

        // Someone else's key, copied over the one in the folder, doesn't pass.
        let d2 = evidence("other");
        sign(&d2.0, &d2.0.join("k"), "pw").unwrap();
        let r = verify(&d2.0, &public).unwrap();
        assert!(r.signed.is_none() && r.signature_error.contains("this ferrule's key"));
    }
}
