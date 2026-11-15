//! Plain-text session logs: escape sequences removed, one timestamp per line.
//!
//! The raw log keeps the wire bytes (right for replay, awkward to read or
//! grep). This is the readable form — what goes into a report appendix.

/// Turns a terminal byte stream into timestamped plain-text lines. Stateful:
/// an escape sequence or a line can be split across chunks.
#[derive(Default)]
pub struct LineStamper {
    state: State,
    line: Vec<u8>,
    stamp: Option<String>, // taken when the line's first byte arrives
}

#[derive(Default, PartialEq)]
enum State {
    #[default]
    Text,
    Esc,
    Csi,
    /// OSC / DCS / other string sequences, ended by BEL or ESC \.
    Str,
    StrEsc,
}

impl LineStamper {
    /// Feed a chunk; returns the completed lines, ready to append to the log.
    /// `now` is called at most once per line, when its first byte arrives.
    pub fn feed(&mut self, chunk: &[u8], now: &dyn Fn() -> String) -> Vec<u8> {
        let mut out = Vec::new();
        for &b in chunk {
            match self.state {
                State::Esc => {
                    self.state = match b {
                        b'[' => State::Csi,
                        b']' | b'P' | b'X' | b'^' | b'_' => State::Str,
                        _ => State::Text, // two-byte sequence
                    };
                }
                State::Csi => {
                    if (0x40..=0x7e).contains(&b) {
                        self.state = State::Text;
                    }
                }
                State::Str => match b {
                    0x07 => self.state = State::Text,
                    0x1b => self.state = State::StrEsc,
                    _ => {}
                },
                State::StrEsc => self.state = if b == b'\\' { State::Text } else { State::Str },
                State::Text => match b {
                    0x1b => self.state = State::Esc,
                    b'\n' => {
                        let stamp = self.stamp.take().unwrap_or_else(now);
                        out.extend_from_slice(stamp.as_bytes());
                        out.push(b' ');
                        out.append(&mut self.line);
                        out.push(b'\n');
                    }
                    // Typed-and-erased characters: apply the erase so the log
                    // shows what was actually on the line.
                    0x08 | 0x7f => {
                        self.line.pop();
                    }
                    b'\r' => {}
                    b'\t' => self.push(b, now),
                    b if b < 0x20 => {}
                    b => self.push(b, now),
                },
            }
        }
        out
    }

    fn push(&mut self, b: u8, now: &dyn Fn() -> String) {
        if self.stamp.is_none() {
            self.stamp = Some(now());
        }
        self.line.push(b);
    }

    /// Whatever is left of an unterminated last line (a prompt, typically).
    pub fn finish(&mut self, now: &dyn Fn() -> String) -> Vec<u8> {
        if self.line.is_empty() {
            return Vec::new();
        }
        let mut out = self.stamp.take().unwrap_or_else(now).into_bytes();
        out.push(b' ');
        out.append(&mut self.line);
        out.push(b'\n');
        out
    }
}

/// `YYYY-MM-DDTHH:MM:SS.mmmZ` for a Unix time in milliseconds. UTC, so a log
/// reads the same wherever it is opened.
pub fn iso_utc(ms: u64) -> String {
    let secs = ms / 1000;
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // Civil-from-days (Howard Hinnant's algorithm), valid for the Unix era.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60,
        ms % 1000
    )
}

pub fn now_iso() -> String {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    iso_utc(ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(chunks: &[&[u8]]) -> String {
        let mut s = LineStamper::default();
        let now = || "T".to_string();
        let mut out = Vec::new();
        for c in chunks {
            out.extend(s.feed(c, &now));
        }
        out.extend(s.finish(&now));
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn strips_escapes_and_stamps_each_line() {
        let got = run(&[b"\x1b[1;31merror\x1b[0m: link down\r\n\x1b]0;title\x07router#"]);
        assert_eq!(got, "T error: link down\nT router#\n");
    }

    #[test]
    fn sequences_split_across_chunks() {
        assert_eq!(
            run(&[b"ab\x1b[3", b"1mcd\x1b", b"[0m\r", b"\nef"]),
            "T abcd\nT ef\n"
        );
        assert_eq!(run(&[b"x\x1b]0;ti", b"tle\x1b", b"\\y\n"]), "T xy\n");
    }

    #[test]
    fn applies_backspaces_and_drops_control_bytes() {
        assert_eq!(run(&[b"shw\x08ow ver\x07\r\n"]), "T show ver\n");
        assert_eq!(run(&[b"a\tb\n\n"]), "T a\tb\nT \n");
    }

    #[test]
    fn iso_utc_known_dates() {
        assert_eq!(iso_utc(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_utc(951_782_400_000), "2000-02-29T00:00:00.000Z");
        assert_eq!(iso_utc(1_700_000_000_123), "2023-11-14T22:13:20.123Z");
        assert_eq!(iso_utc(4_102_444_799_999), "2099-12-31T23:59:59.999Z");
    }
}
