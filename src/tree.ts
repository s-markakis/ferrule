import type { SavedSession } from "./types";

// The session tree's shape, kept apart from the DOM so it can be tested.
// A folder is a `/`-separated path ("villa/core"); nesting is just that path.

export interface TreeGroup {
  folder: string; // full path, "" for ungrouped
  label: string; // last path segment
  depth: number; // 0 for top level
  items: SavedSession[];
}

function matches(s: SavedSession, q: string): boolean {
  return [s.name, s.host, s.user, s.folder, s.path, s.kind].some((v) => v?.toLowerCase().includes(q));
}

// Folders in display order, each with its direct sessions. Ungrouped sessions
// come first; a parent folder appears even when only its subfolders hold
// sessions. A filter keeps matching sessions (and the folders leading to them).
export function groupSessions(saved: SavedSession[], filter = ""): TreeGroup[] {
  const q = filter.trim().toLowerCase();
  const byFolder = new Map<string, SavedSession[]>();
  for (const s of saved) {
    if (q && !matches(s, q)) continue;
    const key = (s.folder ?? "").split("/").map((p) => p.trim()).filter(Boolean).join("/");
    // Every ancestor gets an entry so its header is drawn.
    const parts = key ? key.split("/") : [];
    for (let i = 1; i < parts.length; i++) {
      const anc = parts.slice(0, i).join("/");
      if (!byFolder.has(anc)) byFolder.set(anc, []);
    }
    (byFolder.get(key) ?? byFolder.set(key, []).get(key)!).push(s);
  }
  return [...byFolder.keys()].sort().map((folder) => {
    const parts = folder ? folder.split("/") : [];
    return {
      folder,
      label: parts[parts.length - 1] ?? "",
      depth: Math.max(0, parts.length - 1),
      items: byFolder.get(folder)!,
    };
  });
}

// Every session in a folder or below it — what "open all" opens.
export function sessionsUnder(saved: SavedSession[], folder: string): SavedSession[] {
  return saved.filter((s) => {
    const f = s.folder ?? "";
    return f === folder || f.startsWith(folder + "/");
  });
}

// Add imported sessions that aren't already in the tree (same kind, host and
// folder). Returns how many were added.
export function mergeImported(saved: SavedSession[], imported: SavedSession[]): number {
  let added = 0;
  for (const imp of imported) {
    const dup = saved.some((s) => s.kind === imp.kind && s.host === imp.host && (s.folder ?? "") === (imp.folder ?? ""));
    if (!dup) {
      saved.push(imp);
      added++;
    }
  }
  return added;
}
