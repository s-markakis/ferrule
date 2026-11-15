import { describe, it, expect } from "vitest";
import { captureCommands, cleanCapture, stripVolatile, findError, atPager } from "./capture";

describe("captureCommands", () => {
  it("knows how to dump a config without paging", () => {
    expect(captureCommands("cisco")).toEqual({ pre: "terminal length 0", cmd: "show running-config" });
    expect(captureCommands("mikrotik")).toEqual({ cmd: "/export" });
  });
  it("refuses in config mode and on unknown devices", () => {
    expect(captureCommands("cisco-config")).toHaveProperty("error");
    expect(captureCommands("unknown")).toHaveProperty("error");
    expect(captureCommands("linux")).toHaveProperty("error");
  });
});

describe("cleanCapture", () => {
  it("keeps only what is between the echoed command and the prompt", () => {
    const raw = "sw1#show running-config\r\nBuilding configuration...\r\n\r\nhostname sw1\r\n!\r\nend\r\n\r\nsw1#";
    expect(cleanCapture(raw, "show running-config")).toBe("Building configuration...\n\nhostname sw1\n!\nend");
  });
  it("copes with no echo", () => {
    expect(cleanCapture("/ip address\nadd address=10.0.0.1/24\n[admin@r1] > ", "/export")).toBe(
      "/ip address\nadd address=10.0.0.1/24"
    );
  });
});

describe("stripVolatile", () => {
  it("drops lines that differ between captures of an unchanged config", () => {
    const a = "Building configuration...\nCurrent configuration : 1432 bytes\n! Last configuration change at 10:00\nhostname sw1\nntp clock-period 17180\n";
    const b = "Building configuration...\nCurrent configuration : 1433 bytes\n! Last configuration change at 11:30\nhostname sw1\nntp clock-period 17199\n";
    expect(stripVolatile(a)).toBe(stripVolatile(b));
    expect(stripVolatile(a)).toContain("hostname sw1");
  });
  it("drops the RouterOS export timestamp but not real comments", () => {
    const t = "# 2026-11-14 22:13:20 by RouterOS 7.16\n# model = hAP ax2\n/interface bridge\n";
    expect(stripVolatile(t)).toBe("# model = hAP ax2\n/interface bridge\n");
  });
});

describe("findError", () => {
  it("spots a rejected Cisco command", () => {
    expect(findError("cisco", "sw1(config)#int gi0/99\n                 ^\n% Invalid input detected at '^' marker.\nsw1(config)#")).toMatch(/Invalid input/);
    expect(findError("cisco-config", "% Incomplete command.")).toMatch(/Incomplete/);
  });
  it("spots a rejected RouterOS command", () => {
    expect(findError("mikrotik", "bad command name foo (line 1 column 1)")).toMatch(/bad command name/);
    expect(findError("mikrotik", "expected end of command (line 1 column 20)")).toMatch(/expected end/);
  });
  it("stays quiet on clean output and on devices it does not know", () => {
    expect(findError("cisco", "sw1#show clock\n10:00:00 UTC\nsw1#")).toBeNull();
    expect(findError("mikrotik", "[admin@r1] > /ip address print\n 0 10.0.0.1/24\n")).toBeNull();
    expect(findError("unknown", "% Invalid input")).toBeNull();
  });
});

describe("atPager", () => {
  it("recognises pager prompts", () => {
    expect(atPager(" --More-- ")).toBe(true);
    expect(atPager("-- more --")).toBe(true);
    expect(atPager("sw1#")).toBe(false);
  });
});
