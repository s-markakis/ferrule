//! The one thing the frontend talks to: a byte sink it can write to and resize.
//!
//! Output always flows the other way, as `pty://data` events, regardless of
//! what's behind the session — a local shell, an `ssh` subprocess, or a serial
//! port. This is the seam that lets step 3 add serial without the UI learning a
//! new concept.

use anyhow::Result;

pub trait Transport: Send {
    fn write(&self, bytes: &[u8]) -> Result<()>;
    /// Propagate a terminal size change. Meaningless for serial (no-op there).
    fn resize(&self, rows: u16, cols: u16) -> Result<()>;
}
