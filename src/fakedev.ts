// Stand-ins for devices, for tests. RouterOS replies are recorded from 7.24.4.
import type { Device } from "./detect";
import type { Dev } from "./protect";

export class FakeRos implements Dev {
  device: Device = "mikrotik";
  title: string;
  cols = 200;
  safe = false;
  config: string[] = [];
  private saved: string[] = [];
  private history = ["*1"];
  private next = 2;
  redo: string | null = null; // an undone action, listed first
  gone = false; // the session ended
  takenElsewhere = false;
  mute = false;
  sent: string[] = [];
  neighbours = ["10.0.0.2"];
  breaksOspf = "";
  constructor(title = "r1") {
    this.title = title;
  }
  private get prompt() {
    return `[admin@${this.title}] ${this.safe ? "<SAFE> " : "> "}`;
  }
  private end() {
    this.gone = true;
    // Past 100 actions RouterOS has forgotten how to undo any of them.
    if (this.safe && this.history.includes(this.mark)) {
      this.config = [...this.saved];
      this.neighbours = ["10.0.0.2"];
    }
    this.safe = false;
  }
  private mark = "";
  async exchange(data: string, until: RegExp): Promise<string | null> {
    this.sent.push(data);
    let out = "";
    if (this.mute || this.gone) return null;
    if (data === "\r" || data === "\x03") out = "\r\n" + this.prompt;
    else if (data === "\x18" && this.takenElsewhere) out = "\r\nSafe Mode is taken by current user in another session.\r\nUnroll, release or abort [u/r]? ";
    else if (data === "\x18" && !this.safe) {
      this.safe = true;
      this.saved = [...this.config];
      this.mark = this.history[0];
      out = "\r\nTaking Safe Mode session... Success!\r\n" + this.prompt;
    } else if (data === "\x18") {
      this.safe = false;
      out = "\r\nReleasing Safe Mode... Success!\r\n" + this.prompt + "\r\nSafe Mode released\r\n" + this.prompt;
    } else if (data === "/quit\r") out = this.safe ? "/quit\r\nYou are in Safe Mode. Quitting will unroll changes. Quit? [y/N]: " : "";
    else if (data === "d") out = "Action aborted.\r\n" + this.prompt;
    return until.test(out) ? out : null;
  }
  send(data: string) {
    this.sent.push(data);
    if (data === "y") this.end();
  }
  async drop() {
    this.end();
  }
  async capture(cmd: string): Promise<string | null> {
    this.sent.push(cmd);
    if (this.mute || this.gone) return null;
    const reply = (s: string) => `${cmd}\r\n${s}\r\n${this.prompt}`;
    if (cmd === ":put [:pick [/system history find] 0]") return reply(this.redo ?? this.history[0]);
    if (cmd === ":put [:pick [/system history find where !redoable] 0]") return reply(this.history[0]);
    const m = /where \.id=(\*\w+)/.exec(cmd);
    if (m) return reply(this.history.includes(m[1]) || m[1] === this.redo ? "1" : "0");
    if (cmd.includes("print count-only")) return reply("1");
    if (cmd.startsWith("/routing ospf")) return reply(this.neighbours.map((n) => `0 D router-id=${n} state=Full`).join("\r\n"));
    if (cmd.includes(" print ")) return reply("");
    if (cmd.startsWith(":put")) return reply("ok");
    if (cmd.startsWith("bad")) return reply("bad command name bad (line 1 column 1)");
    this.redo = null; // RouterOS forgets what could be redone at the next change
    this.config.push(cmd);
    if (cmd === this.breaksOspf) this.neighbours = [];
    this.history = [`*${(this.next++).toString(16).toUpperCase()}`, ...this.history].slice(0, 100);
    return reply("");
  }
}

// Config archive on: "Configuration Rollback Confirmed Change", as documented by Cisco.
export class FakeIos implements Dev {
  device: Device = "cisco";
  title = "sw1";
  cols = 200;
  sent: string[] = [];
  pending = false;
  constructor(private readonly archive = true) {}
  async exchange() {
    return null;
  }
  send() {}
  async drop() {}
  async capture(cmd: string): Promise<string | null> {
    this.sent.push(cmd);
    let out = "";
    if (cmd.startsWith("configure terminal revert timer")) {
      if (this.archive) {
        this.pending = true;
        out = "Rollback Confirmed Change: Backing up current running config to flash:cfg-1\r\n";
      }
      this.device = "cisco-config";
    } else if (cmd === "end") this.device = "cisco";
    else if (cmd === "configure confirm") {
      out = this.pending ? "" : "%No Rollback Confirmed Change pending\r\n";
      this.pending = false;
    } else if (cmd === "configure revert now") {
      out = this.pending ? "Rollback Confirmed Change: Rollback starting\r\n" : "%No Rollback Confirmed Change pending\r\n";
      this.pending = false;
    }
    return `${cmd}\r\n${out}${this.title}${this.device === "cisco" ? "#" : "(config)#"}`;
  }
}

export class FakeJunos implements Dev {
  device: Device = "junos";
  title = "mx1";
  cols = 200;
  sent: string[] = [];
  fail = "";
  async exchange() {
    return null;
  }
  send() {}
  async drop() {}
  async capture(cmd: string): Promise<string | null> {
    this.sent.push(cmd);
    let out = "";
    if (cmd === "configure exclusive") this.device = "junos-config";
    else if (cmd === "exit") this.device = "junos";
    else if (cmd.startsWith("commit")) out = this.fail || (cmd === "commit" ? "commit complete" : "commit confirmed will be automatically rolled back in 5 minutes unless confirmed\r\ncommit complete");
    else if (cmd.startsWith("rollback")) out = "load complete";
    return `${cmd}\r\n${out}\r\n${this.device === "junos" ? "admin@mx1> " : "[edit]\r\nadmin@mx1# "}`;
  }
}
