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
