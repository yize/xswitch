/**
 * 按行比较和三方合并文本，用于面板与 AI 同时修改同一个分组时合并双方的改动。
 */

/** 把 base 的第 start 行到第 end 行（不含）替换成 lines */
export interface LineHunk {
  start: number;
  end: number;
  lines: string[];
}

// 去掉相同的开头和结尾后，剩余部分的行数乘积超过这个值就不再细算，按无法比较处理
const MAX_DIFF_CELLS = 4_000_000;

export function splitLines(text: string): string[] {
  return text.split(/\r\n?|\n/);
}

/**
 * 求从 base 变成 next 需要替换的行段。行数太多算不动时返回 null。
 */
export function diffLines(base: string[], next: string[]): LineHunk[] | null {
  let prefix = 0;
  while (
    prefix < base.length &&
    prefix < next.length &&
    base[prefix] === next[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < base.length - prefix &&
    suffix < next.length - prefix &&
    base[base.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const a = base.slice(prefix, base.length - suffix);
  const b = next.slice(prefix, next.length - suffix);
  if (a.length === 0 && b.length === 0) return [];
  if (a.length === 0 || b.length === 0) {
    return [{ start: prefix, end: prefix + a.length, lines: b }];
  }
  if (a.length * b.length > MAX_DIFF_CELLS) return null;

  // 最长公共子序列：lcs[i][j] 是 a[i..] 与 b[j..] 的公共行数
  const width = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lcs[i * width + j] =
        a[i] === b[j]
          ? lcs[(i + 1) * width + j + 1] + 1
          : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
    }
  }

  const hunks: LineHunk[] = [];
  let current: LineHunk | null = null;
  let i = 0;
  let j = 0;
  const flush = () => {
    if (current) hunks.push(current);
    current = null;
  };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      flush();
      i += 1;
      j += 1;
    } else if (
      j < b.length &&
      (i >= a.length || lcs[i * width + j + 1] >= lcs[(i + 1) * width + j])
    ) {
      current ??= { start: prefix + i, end: prefix + i, lines: [] };
      current.lines.push(b[j]);
      j += 1;
    } else {
      current ??= { start: prefix + i, end: prefix + i, lines: [] };
      current.end += 1;
      i += 1;
    }
  }
  flush();
  return hunks;
}

function sameHunk(x: LineHunk, y: LineHunk): boolean {
  return (
    x.start === y.start &&
    x.end === y.end &&
    x.lines.length === y.lines.length &&
    x.lines.every((line, index) => line === y.lines[index])
  );
}

/**
 * 三方合并：mine 和 theirs 都从 base 改出来，改的行互不相邻时合成一份。
 * 双方改了同一处或相邻的行（且改法不同）时返回 null，交给用户决定。
 */
export function mergeText(
  base: string,
  mine: string,
  theirs: string
): string | null {
  if (mine === theirs) return mine;
  if (mine === base) return theirs;
  if (theirs === base) return mine;

  const baseLines = splitLines(base);
  const mineHunks = diffLines(baseLines, splitLines(mine));
  const theirHunks = diffLines(baseLines, splitLines(theirs));
  if (!mineHunks || !theirHunks) return null;

  const all = [
    ...mineHunks.map((hunk) => ({ hunk, side: 0 })),
    ...theirHunks.map((hunk) => ({ hunk, side: 1 })),
  ].sort((x, y) => x.hunk.start - y.hunk.start || x.hunk.end - y.hunk.end);

  const chosen: LineHunk[] = [];
  let index = 0;
  while (index < all.length) {
    // 把相互重叠或首尾相接的改动归成一组
    const group = [all[index]];
    let groupEnd = all[index].hunk.end;
    index += 1;
    while (index < all.length && all[index].hunk.start <= groupEnd) {
      group.push(all[index]);
      groupEnd = Math.max(groupEnd, all[index].hunk.end);
      index += 1;
    }
    if (group.length === 1) {
      chosen.push(group[0].hunk);
      continue;
    }
    // 两边做了一模一样的改动，取一份即可
    if (
      group.length === 2 &&
      group[0].side !== group[1].side &&
      sameHunk(group[0].hunk, group[1].hunk)
    ) {
      chosen.push(group[0].hunk);
      continue;
    }
    return null;
  }

  const output: string[] = [];
  let cursor = 0;
  chosen.forEach((hunk) => {
    output.push(...baseLines.slice(cursor, hunk.start), ...hunk.lines);
    cursor = hunk.end;
  });
  output.push(...baseLines.slice(cursor));
  return output.join("\n");
}
