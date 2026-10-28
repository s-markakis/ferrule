//! Serial console transport — the reason a network engineer reaches for a
//! terminal in the first place (console cables into switches, routers, OOB).
//!
//! Unlike the PTY transports there is no child process: a reader thread polls
//! the port and emits `pty://data`; writes go straight to a cloned handle. A
//! short read timeout keeps the thread responsive to the stop flag so a
//! replaced session doesn't leave a thread blocked on a vanished device.

use crate::transport::Transport;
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
}

impl SerialSession {
    #[allow(clippy::too_many_arguments)]
    pub fn open(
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

        thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while !stop_reader.load(Ordering::Relaxed) {
                match reader.read(&mut buf) {
                    Ok(0) => {}
                    Ok(n) => {
                        let _ = tauri::Emitter::emit(&app, "pty://data", buf[..n].to_vec());
                    }
                    // No byte within the timeout window — normal for an idle line.
                    Err(e) if e.kind() == io::ErrorKind::TimedOut => {}
                    Err(_) => {
                        // Device unplugged or hard error.
                        let _ = tauri::Emitter::emit(&app, "pty://exit", ());
                        break;
                    }
                }
            }
        });

        Ok(Self {
            port: Mutex::new(port),
            stop,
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
}

impl Drop for SerialSession {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}
