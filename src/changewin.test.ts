import { describe, it, expect, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./configs", () => ({ showDiff: vi.fn() }));

import { hostStem, latestBefore } from "./changewin";

describe("change window", () => {
  it("names snapshots the way the backend does", () => {
    expect(hostStem("10.0.0.1")).toBe("10.0.0.1");
    expect(hostStem("cu.usbserial-1@9600")).toBe("cu.usbserial-1_9600");
    expect(hostStem("")).toBe("session");
  });

  it("picks the newest BEFORE for that host only", () => {
    const files = [
      { name: "10.0.0.1-1700000000.100-before.txt", mtime: 100 },
      { name: "10.0.0.1-1700000500.100-before.txt.qsafe", mtime: 500 },
      { name: "10.0.0.1-1700000900.100-after.txt", mtime: 900 },
      { name: "10.0.0.1-1700000950.100.txt", mtime: 950 },
      { name: "10.0.0.11-1700000990.100-before.txt", mtime: 990 },
    ];
    expect(latestBefore(files, "10.0.0.1")).toBe("10.0.0.1-1700000500.100-before.txt.qsafe");
    expect(latestBefore(files, "10.0.0.2")).toBeNull();
  });
});
