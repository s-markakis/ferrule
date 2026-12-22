import { describe, it, expect } from "vitest";
import { ansiStripper, currentLine, detectPrompt, stripAnsi, deviceShort, isNetworkDevice } from "./detect";

describe("detectPrompt", () => {
  it("classifies Cisco user/enable/config prompts", () => {
    expect(detectPrompt("R1>")).toBe("cisco");
    expect(detectPrompt("R1#")).toBe("cisco");
    expect(detectPrompt("R1(config)#")).toBe("cisco-config");
    expect(detectPrompt("SW1(config-if)#")).toBe("cisco-config");
  });

  it("classifies MikroTik prompts (base and menu)", () => {
    expect(detectPrompt("[admin@MikroTik] >")).toBe("mikrotik");
    expect(detectPrompt("[admin@hAP] /interface>")).toBe("mikrotik");
  });

  it("classifies Junos, and its config mode only under [edit]", () => {
    expect(detectPrompt("admin@mx1>")).toBe("junos");
    expect(detectPrompt("admin@mx1#", "[edit protocols ospf]")).toBe("junos-config");
    expect(detectPrompt("root@box#", "")).toBeNull();
  });

  it("does not mistake a shell prompt for Cisco", () => {
    expect(detectPrompt("user@host:~$")).toBe("linux");
    expect(detectPrompt("root@box:/etc#")).toBe("linux");
  });

  it("returns null for non-prompt output", () => {
    expect(detectPrompt("Building configuration...")).toBeNull();
    expect(detectPrompt("")).toBeNull();
  });
});

describe("stripAnsi", () => {
  it("removes CSI and simple escapes", () => {
    expect(stripAnsi("\x1b[31mred\x1b[0m")).toBe("red");
    expect(stripAnsi("\x1b[2K\x1b[1;32mok\x1b[m")).toBe("ok");
  });
});

describe("device helpers", () => {
  it("short labels and network classification", () => {
    expect(deviceShort("mikrotik")).toBe("ROS");
    expect(deviceShort("cisco")).toBe("IOS");
    expect(isNetworkDevice("linux")).toBe(false);
    expect(isNetworkDevice("cisco-config")).toBe(true);
  });
});

// Bytes recorded from a hAP ax lite, RouterOS 7.25.3, over ssh (identity changed).
describe("RouterOS 7 prompt, as really sent", () => {
  const PROMPT = "[\x1b[m\x1b[36madmin\x1b[m@\x1b[m\x1b[32mhap-lab\x1b[m] > ";
  const seen = (raw: string) => detectPrompt(currentLine(stripAnsi(raw)));

  it("is recognised behind its leading carriage returns", () => {
    expect(seen("  name: hap-lab\r\r\n\r\r\r\x1b[9999B\x1b[K" + PROMPT)).toBe("mikrotik");
  });
  it("is recognised inside a menu", () => {
    expect(seen("\r\n\r\r\r\r\x1b[9999B\x1b[K[\x1b[m\x1b[36madmin\x1b[m@\x1b[m\x1b[32mhap-lab\x1b[m] \x1b[m\x1b[36m/ip/address\x1b[m> ")).toBe("mikrotik");
  });
  it("is recognised when redrawn on the same line after a resize", () => {
    expect(seen("\r\n\r\r\r\x1b[K" + PROMPT + "\r" + PROMPT + "\x1b[K")).toBe("mikrotik");
  });
  it("is recognised in safe mode and with cursor save / restore around it", () => {
    expect(detectPrompt("[admin@hap-lab] <SAFE> ")).toBe("mikrotik");
    expect(detectPrompt("[admin@hap-lab] /ip/address<SAFE> ")).toBe("mikrotik");
    expect(seen("\r\n\x1b7\r[admin@hap-lab] > \x1b8")).toBe("mikrotik");
  });
  it("is not claimed for a command being typed, or its output", () => {
    expect(seen("\r\n" + PROMPT + "/system identity print")).toBeNull();
    expect(seen("2 D  192.0.2.47/24  192.0.2.0  bridge1\r")).toBeNull();
  });
});

describe("ansiStripper", () => {
  const RAW = "a\x1b[1;36mb\x1b[0mc\x1b]0;title\x07d\x1b7e\x1b(Bf";
  it("gives the same text however the stream is cut up", () => {
    for (let i = 0; i <= RAW.length; i++) {
      const strip = ansiStripper();
      expect(strip(RAW.slice(0, i)) + strip(RAW.slice(i))).toBe("abcdef");
    }
    const strip = ansiStripper();
    expect([...RAW].map(strip).join("")).toBe("abcdef");
  });
  it("doesn't hold output back for ever on a broken sequence", () => {
    const strip = ansiStripper();
    expect((strip("\x1b]never ends " + "x".repeat(5000)) + strip("tail")).endsWith("tail")).toBe(true);
  });
});
