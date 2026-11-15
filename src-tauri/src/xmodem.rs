//! XMODEM / XMODEM-1K / YMODEM file send — how an image gets onto a device that
//! has nothing but a console (Cisco ROMMON `xmodem`, a bootloader, a bricked
//! switch). The device is the receiver and drives the pace; we answer.
//!
//! Start the receive on the device first (e.g. `xmodem -c flash:image.bin`),
//! then send. Sender only: pulling files off a device has better routes.

use std::io;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const SOH: u8 = 0x01; // 128-byte block
const STX: u8 = 0x02; // 1024-byte block
const EOT: u8 = 0x04;
const ACK: u8 = 0x06;
const NAK: u8 = 0x15;
const CAN: u8 = 0x18;
const PAD: u8 = 0x1a;
const CRC_REQ: u8 = b'C';

const RETRIES: usize = 10;
const BLOCK_TIMEOUT: Duration = Duration::from_secs(10);
// How long to wait for the device to ask for the file at all.
const START_TIMEOUT: Duration = Duration::from_secs(60);
const TIMED_OUT: &str = "timed out waiting for the device";

/// The byte pipe a transfer runs over while it has the session to itself.
pub trait Link: Send {
    fn send(&mut self, bytes: &[u8]) -> io::Result<()>;
    /// One byte, or `None` if nothing arrived within `timeout`.
    fn recv(&mut self, timeout: Duration) -> Option<u8>;
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Proto {
    /// 128-byte blocks; CRC-16 or checksum, whichever the receiver asks for.
    Xmodem,
    /// 1024-byte blocks, CRC-16.
    Xmodem1k,
    /// XMODEM-1K plus a header block carrying the file name and size.
    Ymodem,
}

impl Proto {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "xmodem" => Some(Self::Xmodem),
            "xmodem1k" => Some(Self::Xmodem1k),
            "ymodem" => Some(Self::Ymodem),
            _ => None,
        }
    }
}

pub fn crc16(data: &[u8]) -> u16 {
    let mut crc: u16 = 0;
    for &b in data {
        crc ^= u16::from(b) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 != 0 {
                (crc << 1) ^ 0x1021
            } else {
                crc << 1
            };
        }
    }
    crc
}

struct Sender<'a> {
    link: &'a mut dyn Link,
    cancel: &'a AtomicBool,
    crc: bool,
}

impl Sender<'_> {
    fn check_cancel(&self) -> Result<(), String> {
        if self.cancel.load(Ordering::Relaxed) {
            return Err("cancelled".into());
        }
        Ok(())
    }

    /// Wait for one of `want`, ignoring anything else (a device may still be
    /// printing text). Two consecutive CANs are the receiver cancelling.
    fn expect(&mut self, want: &[u8], total: Duration) -> Result<u8, String> {
        let mut waited = Duration::ZERO;
        let step = Duration::from_millis(500);
        let mut cans = 0;
        while waited < total {
            self.check_cancel()?;
            match self.link.recv(step) {
                Some(b) if want.contains(&b) => return Ok(b),
                Some(CAN) => {
                    cans += 1;
                    if cans >= 2 {
                        return Err("the device cancelled the transfer".into());
                    }
                }
                Some(_) => cans = 0,
                None => waited += step,
            }
        }
        Err(TIMED_OUT.into())
    }

    fn send_block(&mut self, num: u8, payload: &[u8]) -> Result<(), String> {
        let mut frame = Vec::with_capacity(payload.len() + 5);
        frame.push(if payload.len() == 1024 { STX } else { SOH });
        frame.push(num);
        frame.push(!num);
        frame.extend_from_slice(payload);
        if self.crc {
            frame.extend_from_slice(&crc16(payload).to_be_bytes());
        } else {
            frame.push(payload.iter().fold(0u8, |a, &b| a.wrapping_add(b)));
        }
        for _ in 0..RETRIES {
            self.check_cancel()?;
            self.link.send(&frame).map_err(|e| e.to_string())?;
            // A repeated start request counts as "send that again".
            match self.expect(&[ACK, NAK, CRC_REQ], BLOCK_TIMEOUT) {
                Ok(ACK) => return Ok(()),
                Ok(_) => continue,
                Err(e) if e == TIMED_OUT => continue,
                Err(e) => return Err(e),
            }
        }
        Err(format!(
            "block {num} was not acknowledged after {RETRIES} tries"
        ))
    }

    fn send_eot(&mut self) -> Result<(), String> {
        for _ in 0..RETRIES {
            self.link.send(&[EOT]).map_err(|e| e.to_string())?;
            // YMODEM receivers NAK the first EOT by design.
            if self.expect(&[ACK, NAK], BLOCK_TIMEOUT)? == ACK {
                return Ok(());
            }
        }
        Err("end of transfer was not acknowledged".into())
    }
}

fn padded(chunk: &[u8], size: usize, fill: u8) -> Vec<u8> {
    let mut v = chunk.to_vec();
    v.resize(size, fill);
    v
}

/// Send `data` to a device that is already waiting to receive. `progress` is
/// called with the number of file bytes acknowledged so far. On any failure the
/// receiver is told to give up too, so it isn't left waiting on a dead transfer.
pub fn send_file(
    link: &mut dyn Link,
    name: &str,
    data: &[u8],
    proto: Proto,
    progress: &mut dyn FnMut(usize),
    cancel: &AtomicBool,
) -> Result<(), String> {
    let mut s = Sender {
        link,
        cancel,
        crc: true,
    };
    let result = run(&mut s, name, data, proto, progress);
    if result.is_err() {
        // Two CANs cancel a receiver; send a few in case one is lost.
        let _ = s.link.send(&[CAN; 5]);
    }
    result
}

fn run(
    s: &mut Sender,
    name: &str,
    data: &[u8],
    proto: Proto,
    progress: &mut dyn FnMut(usize),
) -> Result<(), String> {
    let start = if proto == Proto::Xmodem {
        &[CRC_REQ, NAK][..]
    } else {
        &[CRC_REQ][..]
    };
    s.crc = s.expect(start, START_TIMEOUT)? == CRC_REQ;

    if proto == Proto::Ymodem {
        // Block 0: "name\0size\0", zero-padded. Base name only.
        let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
        let mut head = base.as_bytes().to_vec();
        head.push(0);
        head.extend_from_slice(data.len().to_string().as_bytes());
        head.push(0);
        if head.len() > 128 {
            return Err("file name too long for a YMODEM header".into());
        }
        s.send_block(0, &padded(&head, 128, 0))?;
        s.expect(&[CRC_REQ], BLOCK_TIMEOUT)?;
    }

    let big = proto != Proto::Xmodem;
    let mut num: u8 = 1;
    let mut sent = 0;
    while sent < data.len() {
        let left = data.len() - sent;
        // 1K mode still uses a short block for a short tail.
        let size = if big && left > 128 { 1024 } else { 128 };
        let take = left.min(size);
        s.send_block(num, &padded(&data[sent..sent + take], size, PAD))?;
        sent += take;
        num = num.wrapping_add(1);
        progress(sent);
    }
    s.send_eot()?;

    if proto == Proto::Ymodem {
        // An all-zero block 0 ends the batch.
        s.expect(&[CRC_REQ], BLOCK_TIMEOUT)?;
        s.send_block(0, &[0u8; 128])?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::{channel, Receiver, Sender as Tx};
    use std::thread;

    struct Chan {
        tx: Tx<u8>,
        rx: Receiver<u8>,
    }

    impl Link for Chan {
        fn send(&mut self, bytes: &[u8]) -> io::Result<()> {
            for &b in bytes {
                let _ = self.tx.send(b);
            }
            Ok(())
        }
        fn recv(&mut self, timeout: Duration) -> Option<u8> {
            self.rx.recv_timeout(timeout).ok()
        }
    }

    fn pair() -> (Chan, Chan) {
        let (a_tx, b_rx) = channel();
        let (b_tx, a_rx) = channel();
        (Chan { tx: a_tx, rx: a_rx }, Chan { tx: b_tx, rx: b_rx })
    }

    fn get(l: &mut Chan) -> u8 {
        l.recv(Duration::from_secs(5)).expect("receiver starved")
    }

    /// Read one block after its SOH/STX. `None` if it fails verification.
    fn read_block(l: &mut Chan, first: u8, crc: bool) -> Option<(u8, Vec<u8>)> {
        let size = if first == STX { 1024 } else { 128 };
        let (num, inv) = (get(l), get(l));
        let data: Vec<u8> = (0..size).map(|_| get(l)).collect();
        let ok = if crc {
            let c = u16::from_be_bytes([get(l), get(l)]);
            c == crc16(&data)
        } else {
            get(l) == data.iter().fold(0u8, |a, &b| a.wrapping_add(b))
        };
        (ok && num == !inv).then_some((num, data))
    }

    /// A minimal receiver. `nak_block` rejects that block number once, to
    /// exercise retransmission. Returns (YMODEM name, bytes received).
    fn receive(
        mut l: Chan,
        ymodem: bool,
        crc: bool,
        nak_block: Option<u8>,
    ) -> (Option<String>, Vec<u8>) {
        let mut name = None;
        let mut size = None;
        l.send(&[if crc { CRC_REQ } else { NAK }]).unwrap();
        if ymodem {
            let first = get(&mut l);
            let (num, head) = read_block(&mut l, first, crc).expect("bad header");
            assert_eq!(num, 0);
            let mut parts = head.split(|&b| b == 0);
            name = Some(String::from_utf8(parts.next().unwrap().to_vec()).unwrap());
            size = String::from_utf8(parts.next().unwrap().to_vec())
                .unwrap()
                .parse::<usize>()
                .ok();
            l.send(&[ACK, CRC_REQ]).unwrap();
        }
        let mut out = Vec::new();
        let mut expect: u8 = 1;
        let mut naked = false;
        let mut eots = 0;
        loop {
            let first = get(&mut l);
            if first == EOT {
                eots += 1;
                if ymodem && eots == 1 {
                    l.send(&[NAK]).unwrap();
                    continue;
                }
                l.send(&[ACK]).unwrap();
                break;
            }
            match read_block(&mut l, first, crc) {
                Some((num, data)) if num == expect && (naked || nak_block != Some(num)) => {
                    out.extend(data);
                    expect = expect.wrapping_add(1);
                    l.send(&[ACK]).unwrap();
                }
                _ => {
                    naked = true;
                    l.send(&[NAK]).unwrap();
                }
            }
        }
        if ymodem {
            l.send(&[CRC_REQ]).unwrap();
            let first = get(&mut l);
            let (_, end) = read_block(&mut l, first, crc).expect("bad end block");
            assert!(end.iter().all(|&b| b == 0));
            l.send(&[ACK]).unwrap();
        }
        match size {
            Some(n) => out.truncate(n),
            None => {
                while out.last() == Some(&PAD) {
                    out.pop();
                }
            }
        }
        (name, out)
    }

    fn roundtrip(
        proto: Proto,
        crc: bool,
        len: usize,
        nak: Option<u8>,
    ) -> (Option<String>, Vec<u8>, Vec<u8>) {
        // Bytes that aren't the pad value, so stripping padding is unambiguous.
        let data: Vec<u8> = (0..len).map(|i| (i % 23) as u8 + 0x30).collect();
        let (mut ours, theirs) = pair();
        let rx = thread::spawn(move || receive(theirs, proto == Proto::Ymodem, crc, nak));
        let mut seen = 0;
        send_file(
            &mut ours,
            "/tmp/dir/image.bin",
            &data,
            proto,
            &mut |n| seen = n,
            &AtomicBool::new(false),
        )
        .unwrap();
        assert_eq!(seen, len);
        let (name, got) = rx.join().unwrap();
        (name, got, data)
    }

    #[test]
    fn crc16_known_value() {
        assert_eq!(crc16(b"123456789"), 0x31c3); // CRC-16/XMODEM check value
    }

    #[test]
    fn xmodem_crc_and_checksum() {
        let (_, got, data) = roundtrip(Proto::Xmodem, true, 1000, None);
        assert_eq!(got, data);
        let (_, got, data) = roundtrip(Proto::Xmodem, false, 300, None);
        assert_eq!(got, data);
    }

    #[test]
    fn xmodem_1k_with_a_retransmitted_block() {
        let (_, got, data) = roundtrip(Proto::Xmodem1k, true, 5000, Some(2));
        assert_eq!(got, data);
    }

    #[test]
    fn block_numbers_wrap_past_255() {
        let (_, got, data) = roundtrip(Proto::Xmodem, true, 128 * 300, None);
        assert_eq!(got, data);
    }

    #[test]
    fn ymodem_carries_base_name_and_exact_size() {
        let (name, got, data) = roundtrip(Proto::Ymodem, true, 2500, Some(1));
        assert_eq!(name.as_deref(), Some("image.bin"));
        assert_eq!(got, data);
    }

    #[test]
    fn receiver_cancel_stops_the_send() {
        let (mut ours, mut theirs) = pair();
        theirs.send(&[CRC_REQ]).unwrap();
        theirs.send(&[CAN, CAN]).unwrap();
        let err = send_file(
            &mut ours,
            "x",
            &[1; 400],
            Proto::Xmodem,
            &mut |_| {},
            &AtomicBool::new(false),
        )
        .unwrap_err();
        assert!(err.contains("cancelled"), "{err}");
    }

    #[test]
    fn operator_cancel_sends_can() {
        let (mut ours, mut theirs) = pair();
        let err = send_file(
            &mut ours,
            "x",
            &[1; 400],
            Proto::Xmodem,
            &mut |_| {},
            &AtomicBool::new(true),
        )
        .unwrap_err();
        assert_eq!(err, "cancelled");
        assert_eq!(get(&mut theirs), CAN);
    }
}
