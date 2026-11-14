//! Telnet and raw-TCP transport — for gear that predates SSH and for terminal
//! servers that expose a console on a TCP port.
//!
//! Telnet is cleartext: credentials and everything typed cross the network
//! readable. It exists here because lab and legacy equipment still needs it,
//! not as something to prefer. The vault never auto-fills a telnet login.

use crate::transport::{spawn_out, Divert, DivertLink, Exit, Flow, Tee, Transport};
use crate::xmodem::Link;
use anyhow::{bail, Context, Result};
use std::collections::HashSet;
use std::io::{Read, Write};
use std::net::{Shutdown, TcpStream, ToSocketAddrs};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::AppHandle;

const IAC: u8 = 255;
const DONT: u8 = 254;
const DO: u8 = 253;
const WONT: u8 = 252;
const WILL: u8 = 251;
const SB: u8 = 250;
const SE: u8 = 240;
const OPT_ECHO: u8 = 1;
const OPT_SGA: u8 = 3;
const OPT_TTYPE: u8 = 24;
const OPT_NAWS: u8 = 31;

#[derive(Default, PartialEq)]
enum St {
    #[default]
    Data,
    Iac,
    Opt(u8),
    Sub,
    SubIac,
}

/// Telnet option negotiation, pared down to what a terminal needs: let the
/// server echo and suppress go-ahead, report the window size and terminal
/// type when asked, refuse everything else.
#[derive(Default)]
pub struct Telnet {
    st: St,
    sub: Vec<u8>,
    naws: bool,
    size: (u16, u16), // cols, rows
    last_cr: bool,
    // Replies already given: answering the same request twice is how two
    // telnet ends get into a negotiation loop.
    said: HashSet<(u8, u8)>,
}

impl Telnet {
    pub fn new(cols: u16, rows: u16) -> Self {
        Self {
            size: (cols, rows),
            ..Self::default()
        }
    }

    fn say(&mut self, reply: &mut Vec<u8>, verb: u8, opt: u8) {
        if self.said.insert((verb, opt)) {
            reply.extend_from_slice(&[IAC, verb, opt]);
        }
    }

    fn naws_frame(&self) -> Vec<u8> {
        let mut f = vec![IAC, SB, OPT_NAWS];
        for v in [self.size.0, self.size.1] {
            for b in v.to_be_bytes() {
                f.push(b);
                if b == IAC {
                    f.push(IAC); // a literal 255 inside a subnegotiation is doubled
                }
            }
        }
        f.extend_from_slice(&[IAC, SE]);
        f
    }

    /// Split received bytes into terminal data and the replies to send back.
    pub fn feed(&mut self, input: &[u8]) -> (Vec<u8>, Vec<u8>) {
        let (mut data, mut reply) = (Vec::with_capacity(input.len()), Vec::new());
        for &b in input {
            match std::mem::take(&mut self.st) {
                St::Data => {
                    if b == IAC {
                        self.st = St::Iac;
                    } else if !(b == 0 && self.last_cr) {
                        // CR NUL is how telnet sends a bare carriage return.
                        data.push(b);
                    }
                    self.last_cr = b == b'\r';
                }
                St::Iac => match b {
                    IAC => data.push(IAC),
                    DO | DONT | WILL | WONT => self.st = St::Opt(b),
                    SB => {
                        self.sub.clear();
                        self.st = St::Sub;
                    }
                    _ => {} // NOP, GA, …
                },
                St::Opt(verb) => match (verb, b) {
                    (DO, OPT_NAWS) => {
                        if self.said.insert((WILL, OPT_NAWS)) {
                            reply.extend_from_slice(&[IAC, WILL, OPT_NAWS]);
                            reply.extend(self.naws_frame());
                        }
                        self.naws = true;
                    }
                    (DO, OPT_TTYPE | OPT_SGA) => self.say(&mut reply, WILL, b),
                    (DO, _) => self.say(&mut reply, WONT, b),
                    (WILL, OPT_ECHO | OPT_SGA) => self.say(&mut reply, DO, b),
                    (WILL, _) => self.say(&mut reply, DONT, b),
                    _ => {} // DONT / WONT need no answer
                },
                St::Sub => {
                    if b == IAC {
                        self.st = St::SubIac;
                    } else {
                        if self.sub.len() < 256 {
                            self.sub.push(b);
                        }
                        self.st = St::Sub;
                    }
                }
                St::SubIac => {
                    if b == SE {
                        // TERMINAL-TYPE SEND -> IS xterm-256color
                        if self.sub == [OPT_TTYPE, 1] {
                            reply.extend_from_slice(&[IAC, SB, OPT_TTYPE, 0]);
                            reply.extend_from_slice(b"xterm-256color");
                            reply.extend_from_slice(&[IAC, SE]);
                        }
                    } else {
                        self.st = St::Sub; // IAC IAC inside a subnegotiation
                    }
                }
            }
        }
        (data, reply)
    }

    /// The frame announcing a new window size, if the server asked for sizes.
    pub fn resize(&mut self, cols: u16, rows: u16) -> Option<Vec<u8>> {
        self.size = (cols, rows);
        self.naws.then(|| self.naws_frame())
    }

    /// Encode typed bytes for the wire: double a literal 255, and send a bare
    /// CR as CR NUL so it isn't taken for half of a CR LF.
    pub fn encode(bytes: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(bytes.len() + 2);
        for (i, &b) in bytes.iter().enumerate() {
            out.push(b);
            if b == IAC {
                out.push(IAC);
            } else if b == b'\r' && bytes.get(i + 1) != Some(&b'\n') {
                out.push(0);
            }
        }
        out
    }
}

pub struct TcpSession {
    stream: Mutex<TcpStream>,
    telnet: Option<Arc<Mutex<Telnet>>>,
    tee: Tee,
    flow: Arc<Flow>,
    divert: Divert,
}

impl TcpSession {
    pub fn connect(
        id: String,
        host: &str,
        port: u16,
        telnet: bool,
        cols: u16,
        rows: u16,
        app: AppHandle,
    ) -> Result<Self> {
        let addr = (host, port)
            .to_socket_addrs()
            .with_context(|| format!("cannot resolve {host}"))?
            .next()
            .with_context(|| format!("cannot resolve {host}"))?;
        let stream = TcpStream::connect_timeout(&addr, Duration::from_secs(10))
            .with_context(|| format!("cannot connect to {host}:{port}"))?;
        let _ = stream.set_nodelay(true);

        let mut reader = stream.try_clone()?;
        let mut replier = stream.try_clone()?;
        let telnet = telnet.then(|| Arc::new(Mutex::new(Telnet::new(cols, rows))));
        let telnet_reader = telnet.clone();
        let tee = Tee::new();
        let tee_reader = tee.clone();
        let flow = Arc::new(Flow::default());
        let out = spawn_out(app, id, flow.clone());
        let divert = Divert::default();
        let divert_reader = divert.clone();

        thread::spawn(move || {
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let chunk = &buf[..n];
                        if divert_reader.take(chunk) {
                            continue; // a file transfer owns the line
                        }
                        let Some(t) = &telnet_reader else {
                            out.data(chunk);
                            tee_reader.feed(chunk);
                            continue;
                        };
                        let (data, reply) = t.lock().unwrap().feed(chunk);
                        if !reply.is_empty() {
                            let _ = replier.write_all(&reply);
                        }
                        if !data.is_empty() {
                            out.data(&data);
                            tee_reader.feed(&data);
                        }
                    }
                }
            }
            out.closed(Exit::default());
        });

        Ok(Self {
            stream: Mutex::new(stream),
            telnet,
            tee,
            flow,
            divert,
        })
    }
}

impl Transport for TcpSession {
    fn write(&self, bytes: &[u8]) -> Result<()> {
        let mut s = self.stream.lock().unwrap();
        if self.telnet.is_some() {
            s.write_all(&Telnet::encode(bytes))?;
        } else {
            s.write_all(bytes)?;
        }
        Ok(())
    }

    fn resize(&self, rows: u16, cols: u16) -> Result<()> {
        if let Some(t) = &self.telnet {
            if let Some(frame) = t.lock().unwrap().resize(cols, rows) {
                self.stream.lock().unwrap().write_all(&frame)?;
            }
        }
        Ok(())
    }

    fn set_log(&self, path: Option<&str>, plain: bool) -> Result<()> {
        self.tee.set_log(path, plain)
    }

    fn set_cast(&self, path: Option<&str>, cols: u16, rows: u16) -> Result<()> {
        self.tee.set_cast(path, cols, rows)
    }

    fn recent(&self) -> Vec<u8> {
        self.tee.recent()
    }

    fn ack(&self, n: usize) {
        self.flow.ack(n);
    }

    fn link(&self) -> Result<Box<dyn Link>> {
        if self.telnet.is_some() {
            // Telnet would need binary mode negotiated end to end.
            bail!("file send needs a serial or raw TCP session, not telnet");
        }
        let mut w = self.stream.lock().unwrap().try_clone()?;
        Ok(Box::new(DivertLink::open(
            &self.divert,
            Box::new(move |b| w.write_all(b)),
        )?))
    }
}

impl Drop for TcpSession {
    fn drop(&mut self) {
        // Unblocks the reader thread, which then reports the close.
        if let Ok(s) = self.stream.lock() {
            let _ = s.shutdown(Shutdown::Both);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn negotiates_the_basics_and_refuses_the_rest() {
        let mut t = Telnet::new(80, 24);
        // server: WILL ECHO, WILL SGA, DO TTYPE, DO NAWS, DO LINEMODE(34), WILL STATUS(5)
        let input = [
            IAC, WILL, OPT_ECHO, IAC, WILL, OPT_SGA, IAC, DO, OPT_TTYPE, IAC, DO, OPT_NAWS, IAC,
            DO, 34, IAC, WILL, 5, b'l', b'o', b'g', b'i', b'n', b':',
        ];
        let (data, reply) = t.feed(&input);
        assert_eq!(data, b"login:");
        let want: Vec<u8> = [
            &[IAC, DO, OPT_ECHO][..],
            &[IAC, DO, OPT_SGA],
            &[IAC, WILL, OPT_TTYPE],
            &[IAC, WILL, OPT_NAWS],
            &[IAC, SB, OPT_NAWS, 0, 80, 0, 24, IAC, SE],
            &[IAC, WONT, 34],
            &[IAC, DONT, 5],
        ]
        .concat();
        assert_eq!(reply, want);
    }

    #[test]
    fn never_answers_the_same_request_twice() {
        let mut t = Telnet::new(80, 24);
        let (_, first) = t.feed(&[IAC, WILL, OPT_ECHO]);
        let (_, again) = t.feed(&[IAC, WILL, OPT_ECHO, IAC, DO, OPT_NAWS, IAC, DO, OPT_NAWS]);
        assert_eq!(first, [IAC, DO, OPT_ECHO]);
        assert_eq!(
            again.iter().filter(|&&b| b == WILL).count(),
            1,
            "one WILL NAWS, no repeats"
        );
    }

    #[test]
    fn sequences_split_across_reads_and_escaped_bytes() {
        let mut t = Telnet::new(80, 24);
        let (d1, r1) = t.feed(&[b'a', IAC]);
        let (d2, r2) = t.feed(&[WILL]);
        let (d3, r3) = t.feed(&[OPT_ECHO, b'b', IAC, IAC, b'\r', 0, b'c']);
        assert_eq!([d1, d2, d3].concat(), [b'a', b'b', IAC, b'\r', b'c']);
        assert_eq!([r1, r2, r3].concat(), [IAC, DO, OPT_ECHO]);
    }

    #[test]
    fn reports_terminal_type_when_asked() {
        let mut t = Telnet::new(80, 24);
        let (_, reply) = t.feed(&[IAC, SB, OPT_TTYPE, 1, IAC, SE]);
        let mut want = vec![IAC, SB, OPT_TTYPE, 0];
        want.extend_from_slice(b"xterm-256color");
        want.extend_from_slice(&[IAC, SE]);
        assert_eq!(reply, want);
    }

    #[test]
    fn window_size_only_after_the_server_asks() {
        let mut t = Telnet::new(80, 24);
        assert!(t.resize(100, 30).is_none());
        t.feed(&[IAC, DO, OPT_NAWS]);
        assert_eq!(
            t.resize(255, 40).unwrap(),
            [IAC, SB, OPT_NAWS, 0, 255, 255, 0, 40, IAC, SE]
        );
    }

    #[test]
    fn encodes_typed_bytes() {
        assert_eq!(Telnet::encode(b"show ver\r"), b"show ver\r\0");
        assert_eq!(Telnet::encode(b"a\r\nb"), b"a\r\nb");
        assert_eq!(Telnet::encode(&[1, IAC, 2]), [1, IAC, IAC, 2]);
    }
}
