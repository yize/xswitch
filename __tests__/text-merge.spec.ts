import { describe, expect, it } from "vitest";
import { diffLines, mergeText, splitLines } from "../src/text-merge";

const base = [
  "{",
  '  "proxy": [',
  '    ["a.com", "b.com"]',
  "  ],",
  "  // 中间的注释",
  '  "cors": [',
  '    "x.com"',
  "  ]",
  "}",
].join("\n");

function replaceLine(text: string, from: string, to: string) {
  return text.replace(from, to);
}

describe("diffLines", () => {
  it("相同内容没有改动", () => {
    expect(diffLines(splitLines(base), splitLines(base))).toEqual([]);
  });

  it("把改动还原成 base 上的行段", () => {
    const next = replaceLine(base, '"x.com"', '"y.com"');
    expect(diffLines(splitLines(base), splitLines(next))).toEqual([
      { start: 6, end: 7, lines: ['    "y.com"'] },
    ]);
  });

  it("分开的两处改动各自成段", () => {
    const a = splitLines("1\n2\n3\n4\n5");
    const b = splitLines("1\nX\n3\n4\nY\n5");
    expect(diffLines(a, b)).toEqual([
      { start: 1, end: 2, lines: ["X"] },
      { start: 4, end: 4, lines: ["Y"] },
    ]);
  });
});

describe("mergeText", () => {
  it("双方改了不同的地方时合在一起", () => {
    const mine = replaceLine(base, "中间的注释", "我加的说明");
    const theirs = replaceLine(base, '"x.com"', '"y.com"');
    const merged = mergeText(base, mine, theirs);
    expect(merged).toContain("我加的说明");
    expect(merged).toContain('"y.com"');
    expect(merged).not.toContain('"x.com"');
  });

  it("一方新增多行、另一方改别处时都保留", () => {
    const mine = replaceLine(base, '    "x.com"', '    "x.com",\n    "z.com"');
    const theirs = replaceLine(base, '["a.com", "b.com"]', '["a.com", "c.com"]');
    expect(mergeText(base, mine, theirs)).toBe(
      base
        .replace('    "x.com"', '    "x.com",\n    "z.com"')
        .replace('["a.com", "b.com"]', '["a.com", "c.com"]')
    );
  });

  it("双方改了同一行且改法不同时不合并", () => {
    const mine = replaceLine(base, '"b.com"', '"mine.com"');
    const theirs = replaceLine(base, '"b.com"', '"theirs.com"');
    expect(mergeText(base, mine, theirs)).toBeNull();
  });

  it("双方改了相邻的行也交给用户决定", () => {
    const mine = replaceLine(base, "  ],", "  ], // mine");
    const theirs = replaceLine(base, '"b.com"', '"theirs.com"');
    expect(mergeText(base, mine, theirs)).toBeNull();
  });

  it("双方做了同样的改动时只保留一份", () => {
    const both = replaceLine(base, '"x.com"', '"y.com"');
    const mine = replaceLine(both, "中间的注释", "我的注释");
    expect(mergeText(base, mine, both)).toBe(mine);
  });

  it("只有一方改了就用改了的那份", () => {
    const changed = replaceLine(base, '"x.com"', '"y.com"');
    expect(mergeText(base, base, changed)).toBe(changed);
    expect(mergeText(base, changed, base)).toBe(changed);
  });

  it("忽略换行符差异", () => {
    const mine = replaceLine(base, "中间的注释", "我的注释").replace(/\n/g, "\r\n");
    const theirs = replaceLine(base, '"x.com"', '"y.com"');
    expect(mergeText(base, mine, theirs)).toBe(
      replaceLine(theirs, "中间的注释", "我的注释")
    );
  });

  it("双方都在末尾追加不同内容时不合并", () => {
    expect(mergeText("a\nb", "a\nb\nmine", "a\nb\ntheirs")).toBeNull();
  });
});
