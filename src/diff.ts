// A minimal line diff (LCS) for config snapshots — enough to show what changed
// between two `show run` / `export` captures, with order preserved. Config
// files are small, so the O(n·m) table is fine.

export interface DiffLine {
  tag: " " | "-" | "+"; // context / removed (in a only) / added (in b only)
  text: string;
}

export function diffLines(a: string[], b: string[]): DiffLine[] {
  const n = a.length;
  const m = b.length;
  // lcs[i][j] = longest common subsequence length of a[i..] and b[j..].
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ tag: " ", text: a[i] });
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      out.push({ tag: "-", text: a[i] });
      i++;
    } else {
      out.push({ tag: "+", text: b[j] });
      j++;
    }
  }
  while (i < n) out.push({ tag: "-", text: a[i++] });
  while (j < m) out.push({ tag: "+", text: b[j++] });
  return out;
}

// Convenience: diff two whole texts by line, returning only the changed lines
// plus a count — what the UI summarises ("+3 −1").
export function diffStats(a: string, b: string): { lines: DiffLine[]; added: number; removed: number } {
  const lines = diffLines(a.split("\n"), b.split("\n"));
  let added = 0;
  let removed = 0;
  for (const l of lines) {
    if (l.tag === "+") added++;
    else if (l.tag === "-") removed++;
  }
  return { lines, added, removed };
}
