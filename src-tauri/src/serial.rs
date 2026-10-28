//! Serial console transport — the reason a network engineer reaches for a
//! terminal in the first place (console cables into switches, routers, OOB).
//!
//! Unlike the PTY transports there is no child process: a reader thread polls
//! the port and emits `pty://data`; writes go straight to a cloned handle. A
//! short read timeout keeps the thread responsive to the stop flag so a
//! replaced session doesn't leave a thread blocked on a vanished device.

use crate::transport::{
    emit_closed, emit_data, new_cast_sink, new_log_sink, new_ring_sink, open_cast, open_log,
    push_ring, ring_snapshot, write_cast, write_log, CastSink, LogSink, RingSink, Transport,
};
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
    log: LogSink,
    cast: CastSink,
    ring: RingSink,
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
        let log = new_log_sink();
        let log_reader = log.clone();
        let cast = new_cast_sink();
        let cast_reader = cast.clone();
        let ring = new_ring_sink();
        let ring_reader = ring.clone();

        thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while !stop_reader.load(Ordering::Relaxed) {
                match reader.read(&mut buf) {
                    Ok(0) => {}
                    Ok(n) => {
                        let chunk = &buf[..n];
                        emit_data(&app, &id, chunk.to_vec());
                        write_log(&log_reader, chunk);
                        write_cast(&cast_reader, chunk);
                        push_ring(&ring_reader, chunk);
                    }
                    // No byte within the timeout window — normal for an idle line.
                    Err(e) if e.kind() == io::ErrorKind::TimedOut => {}
                    Err(_) => {
                        // Device unplugged or hard error.
                        emit_closed(&app, &id);
                        break;
                    }
                }
            }
        });

        Ok(Self {
            port: Mutex::new(port),
            stop,
            log,
            cast,
            ring,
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

    fn set_log(&self, path: Option<&str>) -> Result<()> {
        open_log(&self.log, path)
    }

    fn set_cast(&self, path: Option<&str>, cols: u16, rows: u16) -> Result<()> {
        open_cast(&self.cast, path, cols, rows)
    }

    fn recent(&self) -> Vec<u8> {
        ring_snapshot(&self.ring)
    }
}

impl Drop for SerialSession {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}
