//! SFTP and tunnels against a real, throwaway sshd on 127.0.0.1 — the parts a
//! unit test of the argument builder can't prove. Skipped where OpenSSH's server
//! isn't installed. Everything rides a control socket, as it does from a tab,
//! and the master uses its own known_hosts, so `~/.ssh` is never written.

use crate::sftp::{self, Conn};
use crate::sshargs::Target;
use crate::tunnels::{TunnelReq, Tunnels};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

const SSHD: &str = "/usr/sbin/sshd";
const SSH: &str = "/usr/bin/ssh";

fn free_port() -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    l.local_addr().unwrap().port()
}

fn wait_for(what: &str, mut ok: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(10);
    while !ok() {
        assert!(Instant::now() < end, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(30));
    }
}

fn keygen(path: &Path) {
    let ok = Command::new("ssh-keygen")
        .args(["-q", "-t", "ed25519", "-N", "", "-f"])
        .arg(path)
        .status()
        .unwrap()
        .success();
    assert!(ok, "ssh-keygen");
}

struct Lab {
    dir: PathBuf,
    port: u16,
    user: String,
    sshd: Child,
    master: Child,
}

impl Lab {
    /// None where there is no sshd to run.
    fn start(name: &str) -> Option<Lab> {
        let user = std::env::var("USER").ok()?;
        // As when started from the Finder.
        for v in ["LANG", "LC_ALL", "LC_CTYPE"] {
            std::env::remove_var(v);
        }
        if !Path::new(SSHD).exists() || !Path::new(SSH).exists() {
            eprintln!("no sshd here — skipping");
            return None;
        }
        // Short: a Unix socket path is limited to ~104 bytes.
        let dir = PathBuf::from(format!("/tmp/fer-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("files")).unwrap();
        keygen(&dir.join("host"));
        keygen(&dir.join("id"));
        std::fs::copy(dir.join("id.pub"), dir.join("authorized")).unwrap();
        let port = free_port();
        let sftp = ["/usr/libexec/sftp-server", "/usr/lib/openssh/sftp-server"]
            .into_iter()
            .find(|p| Path::new(p).exists())
            .unwrap_or("internal-sftp");
        let d = dir.display();
        std::fs::write(
            dir.join("sshd_config"),
            format!(
                "Port {port}\nListenAddress 127.0.0.1\nHostKey {d}/host\n\
                 AuthorizedKeysFile {d}/authorized\nPidFile none\nStrictModes no\n\
                 PasswordAuthentication no\nKbdInteractiveAuthentication no\n\
                 Subsystem sftp {sftp}\n"
            ),
        )
        .unwrap();
        let sshd = Command::new(SSHD)
            .args(["-D", "-e", "-f"])
            .arg(dir.join("sshd_config"))
            .stdin(Stdio::null())
            .stderr(std::fs::File::create(dir.join("sshd.log")).unwrap())
            .spawn()
            .unwrap();
        wait_for("sshd", || TcpStream::connect(("127.0.0.1", port)).is_ok());
        let master = Command::new(SSH)
            .args(["-F", "none", "-N", "-o", "BatchMode=yes", "-o"])
            .args([
                "StrictHostKeyChecking=accept-new",
                "-o",
                "IdentitiesOnly=yes",
            ])
            .args(["-o", "IdentityAgent=none", "-o", "ControlMaster=yes", "-o"])
            .arg(format!("UserKnownHostsFile={d}/known"))
            .args(["-o", &format!("ControlPath={d}/ctl"), "-i"])
            .arg(dir.join("id"))
            .args(["-p", &port.to_string(), &format!("{user}@127.0.0.1")])
            .stdin(Stdio::null())
            .stderr(std::fs::File::create(dir.join("ssh.log")).unwrap())
            .spawn()
            .unwrap();
        let lab = Lab {
            dir,
            port,
            user,
            sshd,
            master,
        };
        wait_for("the ssh master", || lab.ctl().exists());
        Some(lab)
    }

    fn ctl(&self) -> PathBuf {
        self.dir.join("ctl")
    }

    fn conn<'a>(&'a self, ctl: &'a Path) -> Conn<'a> {
        Conn {
            target: Target {
                host: "127.0.0.1",
                user: Some(&self.user),
                port: Some(self.port),
                legacy: false,
                jump: None,
            },
            ctl: Some(ctl),
        }
    }

    fn tunnel(&self, kind: &str, bind: String, dest: Option<String>) -> TunnelReq {
        TunnelReq {
            kind: kind.into(),
            bind,
            dest,
            host: "127.0.0.1".into(),
            user: Some(self.user.clone()),
            port: Some(self.port),
            legacy: false,
            jump: None,
            via: None,
        }
    }
}

impl Drop for Lab {
    fn drop(&mut self) {
        for c in [&mut self.master, &mut self.sshd] {
            let _ = c.kill();
            let _ = c.wait();
        }
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// A one-line echo server standing in for a device's web page.
fn echo_server() -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for s in l.incoming().flatten() {
            let mut s = s;
            let mut b = [0u8; 64];
            if let Ok(n) = s.read(&mut b) {
                let _ = s.write_all(&b[..n]);
            }
        }
    });
    port
}

fn echoes(mut s: TcpStream) -> bool {
    s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut b = [0u8; 4];
    s.write_all(b"ping").is_ok() && s.read_exact(&mut b).is_ok() && &b == b"ping"
}

#[test]
fn sftp_moves_real_files() {
    let Some(lab) = Lab::start("sftp") else {
        return;
    };
    let ctl = lab.ctl();
    let c = lab.conn(&ctl);
    let remote = lab.dir.join("files");
    let r = |n: &str| remote.join(n).to_string_lossy().into_owned();
    let l = |n: &str| lab.dir.join(n).to_string_lossy().into_owned();
    let bytes: Vec<u8> = (0..300_000u32).map(|i| (i * 7) as u8).collect();
    std::fs::write(l("up.bin"), &bytes).unwrap();
    std::fs::create_dir(remote.join("backups")).unwrap();

    // Names that have to survive quoting on the way in and parsing on the way out.
    for name in [
        "plain.rsc",
        "two  spaces.cfg",
        "quo\"te.cfg",
        "back\\slash",
        "Ελλάδα.txt",
    ] {
        sftp::put(&c, &l("up.bin"), &r(name)).unwrap_or_else(|e| panic!("put {name}: {e}"));
        assert_eq!(
            std::fs::read(remote.join(name)).unwrap(),
            bytes,
            "put {name}"
        );
        sftp::get(&c, &r(name), &l("down.bin")).unwrap_or_else(|e| panic!("get {name}: {e}"));
        assert_eq!(
            std::fs::read(lab.dir.join("down.bin")).unwrap(),
            bytes,
            "get {name}"
        );
        let seen = sftp::list(&c, &r("")).unwrap();
        let e = seen.iter().find(|e| e.name == name).unwrap_or_else(|| {
            panic!(
                "{name} missing from {:?}",
                seen.iter().map(|e| &e.name).collect::<Vec<_>>()
            )
        });
        assert_eq!((e.is_dir, e.size), (false, 300_000), "{name}");
    }
    assert!(sftp::list(&c, &r("")).unwrap()[0].is_dir, "folders first");

    // Failures are errors, not empty successes.
    assert!(sftp::get(&c, &r("missing"), &l("x")).is_err());
    assert!(sftp::put(&c, &l("nope"), &r("x")).is_err());
    assert!(sftp::list(&c, &r("missing")).is_err());
}

#[test]
fn tunnels_carry_traffic_and_close() {
    let Some(mut lab) = Lab::start("tun") else {
        return;
    };
    let device = echo_server();
    let t = Tunnels::default();
    let open = |kind: &str, dest: Option<String>| {
        let port = free_port();
        let req = lab.tunnel(kind, format!("127.0.0.1:{port}"), dest);
        let info = t
            .open(SSH, &req, Some(lab.ctl()), &port.to_string())
            .unwrap();
        assert!(info.shared, "rides the tab's connection");
        (info.id, port)
    };
    let dest = || Some(format!("127.0.0.1:{device}"));
    let dial = |p: u16| TcpStream::connect(("127.0.0.1", p));

    let (local, lp) = open("local", dest());
    assert!(echoes(dial(lp).unwrap()), "local forward");
    let (_, rp) = open("remote", dest());
    assert!(echoes(dial(rp).unwrap()), "remote forward");
    let (_, sp) = open("dynamic", None);
    let mut s = dial(sp).unwrap();
    s.write_all(&[5, 1, 0]).unwrap();
    let mut two = [0u8; 2];
    s.read_exact(&mut two).unwrap();
    let mut ask = vec![5, 1, 0, 1, 127, 0, 0, 1];
    ask.extend(device.to_be_bytes());
    s.write_all(&ask).unwrap();
    let mut ten = [0u8; 10];
    s.read_exact(&mut ten).unwrap();
    assert_eq!((two, ten[1]), ([5, 0], 0), "SOCKS accepted");
    assert!(echoes(s), "SOCKS forward");
    assert_eq!(t.list().len(), 3);

    // Closing one stops it listening and leaves the others up.
    t.close(&local);
    wait_for("the local forward to stop", || dial(lp).is_err());
    assert_eq!(t.list().len(), 2);
    assert!(echoes(dial(rp).unwrap()), "the remote forward is still up");

    // A port that is taken is an error, not a tunnel that isn't there.
    let busy = TcpListener::bind("127.0.0.1:0").unwrap();
    let bind = format!("127.0.0.1:{}", busy.local_addr().unwrap().port());
    assert!(t
        .open(
            SSH,
            &lab.tunnel("local", bind, dest()),
            Some(lab.ctl()),
            "busy"
        )
        .is_err());

    // The tab closing takes its tunnels with it.
    let pid = lab.master.id().to_string();
    Command::new("kill").arg(&pid).status().unwrap();
    let _ = lab.master.wait();
    wait_for("tunnels to end with the tab", || t.list().is_empty());
}
