import { describe, it, expect } from "vitest";
import { buildSpec, type ConnectForm } from "./connect";

const form = (o: Partial<ConnectForm>): ConnectForm => ({
  kind: "ssh", host: "", port: "", user: "", jump: "", legacy: false,
  path: "", baud: "9600", framing: "8N1", flow: "none", ...o,
});

describe("buildSpec", () => {
  it("builds an SSH session from separate fields", () => {
    expect(buildSpec(form({ host: "10.0.0.1", user: "admin", port: "2222", legacy: true, jump: "me@bastion" }))).toEqual({
      kind: "ssh", host: "10.0.0.1", user: "admin", port: 2222, legacy: true, jump: "me@bastion",
    });
  });
  it("leaves optional SSH fields unset so ssh_config still applies", () => {
    expect(buildSpec(form({ host: " rtr " }))).toEqual({
      kind: "ssh", host: "rtr", user: undefined, port: undefined, legacy: false, jump: undefined,
    });
  });
  it("accepts a pasted user@host:port; the separate fields win", () => {
    expect(buildSpec(form({ host: "admin@sw1:22" }))).toMatchObject({ host: "sw1", user: "admin", port: 22 });
    expect(buildSpec(form({ host: "admin@sw1:22", user: "root", port: "23" }))).toMatchObject({ user: "root", port: 23 });
  });
  it("defaults telnet to port 23 but makes a raw socket name its port", () => {
    expect(buildSpec(form({ kind: "telnet", host: "pdu" }))).toEqual({ kind: "tcp", host: "pdu", port: 23, telnet: true });
    expect(buildSpec(form({ kind: "tcp", host: "ts" }))).toMatch(/port/);
    expect(buildSpec(form({ kind: "tcp", host: "ts", port: "2001" }))).toEqual({ kind: "tcp", host: "ts", port: 2001, telnet: false });
  });
  it("rejects a missing host and impossible ports", () => {
    expect(buildSpec(form({}))).toMatch(/host/);
    for (const port of ["0", "65536", "-1", "22x", "1.5"]) expect(buildSpec(form({ host: "h", port }))).toMatch(/port/);
  });
  it("builds and validates serial", () => {
    expect(buildSpec(form({ kind: "serial", path: "/dev/cu.x", framing: "7e1", flow: "hardware" }))).toEqual({
      kind: "serial", path: "/dev/cu.x", baud: 9600, framing: "7E1", flow: "hardware",
    });
    expect(buildSpec(form({ kind: "serial" }))).toMatch(/serial port/);
    expect(buildSpec(form({ kind: "serial", path: "/dev/x", baud: "fast" }))).toMatch(/baud/);
    expect(buildSpec(form({ kind: "serial", path: "/dev/x", baud: "9600abc" }))).toMatch(/baud/);
    expect(buildSpec(form({ kind: "serial", path: "/dev/x", framing: "9N1" }))).toMatch(/framing/);
  });
  it("builds a local shell", () => {
    expect(buildSpec(form({ kind: "local" }))).toEqual({ kind: "local" });
  });
});
