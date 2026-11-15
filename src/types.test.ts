import { describe, it, expect } from "vitest";
import {
  specTitle,
  sshKey,
  specToSaved,
  savedToSpec,
  parseTarget,
  toCr,
} from "./types";

describe("specTitle", () => {
  it("renders each transport", () => {
    expect(specTitle({ kind: "ssh", host: "h", user: "u", port: 2222, legacy: false })).toBe("u@h:2222");
    expect(specTitle({ kind: "ssh", host: "h", legacy: false })).toBe("h");
    expect(specTitle({ kind: "serial", path: "/dev/cu.x", baud: 9600 })).toBe("cu.x@9600");
    expect(specTitle({ kind: "local" })).toBe("local");
  });
});

describe("sshKey", () => {
  it("is canonical and stable", () => {
    expect(sshKey({ kind: "ssh", host: "h", user: "u", port: 22, legacy: false })).toBe("u@h:22");
    expect(sshKey({ kind: "ssh", host: "h", legacy: false })).toBe("@h:22");
    expect(sshKey({ kind: "local" })).toBeNull();
  });
});

describe("spec <-> saved roundtrip", () => {
  it("ssh", () => {
    const spec = { kind: "ssh", host: "10.0.0.1", user: "admin", port: 2222, legacy: true } as const;
    const saved = specToSaved(spec, "core", "villa");
    expect(saved).toMatchObject({ name: "core", folder: "villa", kind: "ssh", legacy: true });
    expect(savedToSpec(saved)).toEqual(spec);
  });

  it("serial", () => {
    const spec = { kind: "serial", path: "/dev/cu.x", baud: 115200 } as const;
    expect(savedToSpec(specToSaved(spec, "con"))).toEqual(spec);
  });
});

describe("parseTarget", () => {
  it("splits user@host:port", () => {
    expect(parseTarget("admin@10.0.0.1:2222")).toEqual({ host: "10.0.0.1", user: "admin", port: 2222 });
    expect(parseTarget("host")).toEqual({ host: "host", user: undefined, port: undefined });
    expect(parseTarget("u@h")).toEqual({ host: "h", user: "u", port: undefined });
  });

  it("rejects an out-of-range port", () => {
    expect(parseTarget("h:99999").port).toBeUndefined();
  });
});

describe("toCr", () => {
  it("converts LF and CRLF to CR", () => {
    expect(toCr("a\nb\r\nc\n")).toBe("a\rb\rc\r");
  });
});

import { parseConnect, parseFraming, enableKey } from "./types";

describe("parseConnect", () => {
  it("treats a bare target as SSH", () => {
    expect(parseConnect("admin@10.0.0.1:2222", true, "ops@b")).toEqual({
      kind: "ssh", host: "10.0.0.1", user: "admin", port: 2222, legacy: true, jump: "ops@b",
    });
  });
  it("opens telnet and raw TCP from a scheme", () => {
    expect(parseConnect("telnet://10.0.0.1", false)).toEqual({ kind: "tcp", host: "10.0.0.1", port: 23, telnet: true });
    expect(parseConnect("TELNET://ts1:2003", false)).toEqual({ kind: "tcp", host: "ts1", port: 2003, telnet: true });
    expect(parseConnect("tcp://ts1:4001", false)).toEqual({ kind: "tcp", host: "ts1", port: 4001, telnet: false });
  });
  it("needs a port for a raw socket and a host for anything", () => {
    expect(parseConnect("tcp://ts1", false)).toBeNull();
    expect(parseConnect("  ", false)).toBeNull();
    expect(parseConnect("telnet://", false)).toBeNull();
  });
});

describe("parseFraming", () => {
  it("reads the usual notations", () => {
    expect(parseFraming("8N1")).toEqual({ dataBits: 8, parity: "none", stopBits: 1 });
    expect(parseFraming("7e1")).toEqual({ dataBits: 7, parity: "even", stopBits: 1 });
    expect(parseFraming(" 8O2 ")).toEqual({ dataBits: 8, parity: "odd", stopBits: 2 });
  });
  it("rejects nonsense", () => {
    for (const bad of ["", "9N1", "8X1", "8N3", "8N", "81N"]) expect(parseFraming(bad)).toBeNull();
  });
});

describe("tcp and serial specs", () => {
  it("round-trip through the saved form", () => {
    const tcp = { kind: "tcp" as const, host: "ts1", port: 2003, telnet: true };
    expect(savedToSpec(specToSaved(tcp, "con"))).toEqual(tcp);
    expect(specTitle(tcp)).toBe("telnet://ts1:2003");
    const ser = { kind: "serial" as const, path: "/dev/cu.usb", baud: 115200, framing: "7E1", flow: "hardware" as const };
    expect(savedToSpec(specToSaved(ser, "x"))).toEqual(ser);
  });
  it("keys enable secrets separately from logins", () => {
    expect(enableKey({ kind: "ssh", host: "h", user: "u", legacy: false })).toBe("enable:u@h:22");
    expect(enableKey({ kind: "tcp", host: "ts1", port: 23, telnet: true })).toBe("enable:telnet://ts1:23");
    expect(enableKey({ kind: "local" })).toBeNull();
  });
});
