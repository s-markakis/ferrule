import { describe, it, expect } from "vitest";
import { detectPrompt, stripAnsi, deviceShort, isNetworkDevice } from "./detect";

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
