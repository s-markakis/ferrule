//! Serial console transport — the reason a network engineer reaches for a
//! terminal in the first place (console cables into switches, routers, OOB).
//!
//! Unlike the PTY transports there is no child process: a reader thread polls
//! the port and emits `pty://data`; writes go straight to a cloned handle. A
//! short read timeout keeps the thread responsive to the stop flag so a
//! replaced session doesn't leave a thread blocked on a vanished device.

use crate::transport::{spawn_out, Divert, DivertLink, Exit, Flow, Tee, Transport};
use crate::xmodem::Link;
use anyhow::Result;
use serialport::{DataBits, FlowControl, Parity, SerialPort, StopBits};
use std::io::{self, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

pub struct SerialSession {
    port: Mutex<Box<dyn SerialPort>>,
    stop: Arc<AtomicBool>,
    tee: Tee,
    flow: Arc<Flow>,
    divert: Divert,
}

impl SerialSession {
    #[allow(clippy::too_many_arguments)]
    pub fn open(
        id: String,
        path: &str,
        baud: u32,
        data_bits: Option<u8>,
        parity: Option<&str>,
        stop_bits: Option<u8>,
        flow: Option<&str>,
        app: tauri::AppHandle,
    ) -> Result<Self> {
        let data_bits = match data_bits.unwrap_or(8) {
            5 => DataBits::Five,
            6 => DataBits::Six,
            7 => DataBits::Seven,
            _ => DataBits::Eight,
        };
        let parity = match parity.unwrap_or("none") {
            "odd" => Parity::Odd,
            "even" => Parity::Even,
            _ => Parity::None,
        };
        let stop_bits = match stop_bits.unwrap_or(1) {
            2 => StopBits::Two,
            _ => StopBits::One,
        };
        let flow = match flow.unwrap_or("none") {
            "software" => FlowControl::Software,
            "hardware" => FlowControl::Hardware,
            _ => FlowControl::None,
        };

        let port = serialport::new(path, baud)
            .data_bits(data_bits)
            .parity(parity)
            .stop_bits(stop_bits)
            .flow_control(flow)
            // Short, so the reader loop checks the stop flag ~20x/sec.
            .timeout(Duration::from_millis(50))
            .open()?;

        let mut reader = port.try_clone()?;
        let stop = Arc::new(AtomicBool::new(false));
        let stop_reader = stop.clone();
        let tee = Tee::new();
        let tee_reader = tee.clone();
        let flow = Arc::new(Flow::default());
        let out = spawn_out(app, id, flow.clone());

        let divert = Divert::default();
        let divert_reader = divert.clone();

        thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while !stop_reader.load(Ordering::Relaxed) {
                match reader.read(&mut buf) {
                    Ok(0) => {}
                    Ok(n) => {
                        if divert_reader.take(&buf[..n]) {
                            continue; // a file transfer owns the line
                        }
                        out.data(&buf[..n]);
                        tee_reader.feed(&buf[..n]);
                    }
                    // No byte within the timeout window — normal for an idle line.
                    Err(e) if e.kind() == io::ErrorKind::TimedOut => {}
                    Err(_) => {
                        // Device unplugged or hard error.
                        out.closed(Exit::default());
                        break;
                    }
                }
            }
        });

        Ok(Self {
            port: Mutex::new(port),
            stop,
            tee,
            flow,
            divert,
        })
    }
}

impl Transport for SerialSession {
    fn write(&self, bytes: &[u8]) -> Result<()> {
        let mut p = self.port.lock().unwrap();
        p.write_all(bytes)?;
        p.flush()?;
        Ok(())
    }

    fn resize(&self, _rows: u16, _cols: u16) -> Result<()> {
        // A serial line has no window size.
        Ok(())
    }

    fn set_log(&self, path: Option<&str>, plain: bool) -> Result<()> {
        self.tee.set_log(path, plain)
    }

    fn send_break(&self, ms: u64) -> Result<()> {
        let p = self.port.lock().unwrap();
        p.set_break()?;
        thread::sleep(Duration::from_millis(ms.clamp(50, 2000)));
        p.clear_break()?;
        Ok(())
    }

    fn link(&self) -> Result<Box<dyn Link>> {
        let mut w = self.port.lock().unwrap().try_clone()?;
        Ok(Box::new(DivertLink::open(
            &self.divert,
            Box::new(move |b| {
                w.write_all(b)?;
                w.flush()
            }),
        )?))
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
}

impl Drop for SerialSession {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}
