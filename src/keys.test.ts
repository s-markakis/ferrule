import { describe, it, expect } from "vitest";
import { shortcutFor, modalCloseId } from "./keys";

type K = Parameters<typeof shortcutFor>[0];
const ev = (code: string, mods: Partial<K> = {}): K => ({
  code,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  ...mods,
});

describe("shortcutFor — macOS (⌘)", () => {
  const mac = true;
  it("maps ⌘ combos to app actions", () => {
    expect(shortcutFor(ev("KeyT", { metaKey: true }), mac)).toBe("newTab");
    expect(shortcutFor(ev("KeyW", { metaKey: true }), mac)).toBe("closeTab");
    expect(shortcutFor(ev("KeyK", { metaKey: true }), mac)).toBe("palette");
    expect(shortcutFor(ev("Equal", { metaKey: true }), mac)).toBe("zoomIn");
    expect(shortcutFor(ev("Digit3", { metaKey: true }), mac)).toBe("tab3");
  });

  it("never claims Ctrl combos — those belong to the shell (^D, ^W, ^K…)", () => {
    for (const code of ["KeyD", "KeyW", "KeyK", "KeyB", "KeyF", "KeyT"]) {
      expect(shortcutFor(ev(code, { ctrlKey: true }), mac)).toBeNull();
    }
  });

  it("ignores ⌘ with Ctrl or Option held (not ours)", () => {
    expect(shortcutFor(ev("KeyW", { metaKey: true, ctrlKey: true }), mac)).toBeNull();
    expect(shortcutFor(ev("KeyW", { metaKey: true, altKey: true }), mac)).toBeNull();
  });

  it("ignores plain keys and unmapped combos", () => {
    expect(shortcutFor(ev("KeyW"), mac)).toBeNull();
    expect(shortcutFor(ev("KeyQ", { metaKey: true }), mac)).toBeNull();
  });

  it("uses the physical key, so a Greek layout still works", () => {
    // ⌘ + the key in the W position on a Greek layout still reports code KeyW.
    expect(shortcutFor(ev("KeyW", { metaKey: true }), mac)).toBe("closeTab");
  });
});

describe("shortcutFor — Windows / Linux (Ctrl+Shift)", () => {
  const mac = false;
  it("maps Ctrl+Shift combos to app actions", () => {
    expect(shortcutFor(ev("KeyT", { ctrlKey: true, shiftKey: true }), mac)).toBe("newTab");
    expect(shortcutFor(ev("KeyW", { ctrlKey: true, shiftKey: true }), mac)).toBe("closeTab");
    expect(shortcutFor(ev("Digit1", { ctrlKey: true, shiftKey: true }), mac)).toBe("tab1");
  });

  it("leaves plain Ctrl combos to the terminal", () => {
    expect(shortcutFor(ev("KeyW", { ctrlKey: true }), mac)).toBeNull();
    expect(shortcutFor(ev("KeyD", { ctrlKey: true }), mac)).toBeNull();
    expect(shortcutFor(ev("KeyC", { ctrlKey: true }), mac)).toBeNull();
  });

  it("does not treat the Meta/Windows key as the modifier", () => {
    expect(shortcutFor(ev("KeyT", { metaKey: true }), mac)).toBeNull();
  });
});

describe("modalCloseId", () => {
  it("maps a panel to its close button", () => {
    expect(modalCloseId("sftpModal")).toBe("sftpClose");
    expect(modalCloseId("cfgModal")).toBe("cfgClose");
  });

  it("returns null for modals that handle Escape themselves", () => {
    expect(modalCloseId("palModal")).toBeNull();
    expect(modalCloseId("pasteModal")).toBeNull();
  });

  it("returns null for anything that is not a modal id", () => {
    expect(modalCloseId("terms")).toBeNull();
    expect(modalCloseId("Modal")).toBeNull();
  });
});
