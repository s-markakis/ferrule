// Keyword highlighting: wrap matched words in an SGR colour before handing the
// text to xterm. Opt-in (off by default) and deliberately simple.
//
// Caveats, acceptable for line-oriented network-gear output:
//  - We reset only the foreground (`\x1b[39m`), not all attributes, so we don't
//    clobber the device's bold/background — but a non-default fg in effect
//    before a match is reset to default after it.
//  - A keyword split across two read chunks won't match. We don't hold bytes
//    back (that would stall interactive output), so the odd boundary miss is
//    expected.

interface Rule {
  re: RegExp;
  sgr: string;
}

// Ordered; earlier rules win a given word because later ones can't match inside
// the injected escape. Tuned for Cisco/RouterOS/syslog style output.
const RULES: Rule[] = [
  // Cisco %FACILITY-SEVERITY-MNEMONIC — no \b: it starts with '%', which isn't a
  // word char, so a leading \b would fail right after a space.
  { re: /%[A-Z][A-Z0-9_]*-[0-7]-[A-Z0-9_]+/g, sgr: "1;31" }, // bold red
  { re: /\b(?:error|err|fail(?:ed|ure)?|denied|deny|down|unreachable|invalid|critical)\b/gi, sgr: "1;31" }, // bold red
  { re: /\b(?:warn(?:ing)?|notice|retry|retrying|timeout|timed[- ]?out|degraded)\b/gi, sgr: "33" }, // yellow
  { re: /\b(?:up|ok|success(?:ful)?|established|connected|permit(?:ted)?|allow(?:ed)?|active|enabled)\b/gi, sgr: "32" }, // green
];

let enabled = false;

export function isHighlight(): boolean {
  return enabled;
}

export function toggleHighlight(): boolean {
  enabled = !enabled;
  return enabled;
}

export function highlight(text: string): string {
  let out = text;
  for (const r of RULES) {
    r.re.lastIndex = 0;
    out = out.replace(r.re, (m) => `\x1b[${r.sgr}m${m}\x1b[39m`);
  }
  return out;
}
