import { describe, expect, it } from "vitest";
import { describeRuleProblems } from "../src/rule-problems";

const items = [
  { id: "0", name: "Current", active: true },
  { id: "1", name: "线上调试", active: true },
];

describe("describeRuleProblems", () => {
  it("还没有结果时不提示", () => {
    expect(describeRuleProblems(null, items)).toEqual([]);
  });

  it("整批失败时只给一条总提示", () => {
    expect(
      describeRuleProblems(
        { ok: false, ruleCount: 0, skipped: [], error: "quota" },
        items
      )
    ).toEqual(["全部规则未能生效：quota"]);
  });

  it("逐条说明被跳过的规则：分组、位置、类型、匹配串和原因", () => {
    expect(
      describeRuleProblems(
        {
          ok: true,
          ruleCount: 3,
          skipped: [
            { kind: "proxy", group: "1", index: 1, pattern: "(?=x)", reason: "浏览器不支持该正则写法" },
            { kind: "pages", group: "0", index: 0, reason: "没有合法域名" },
            { kind: "config", group: "1", index: 0, reason: "有语法错误" },
            { kind: "headers", group: "9", index: 0, reason: "header 名不合法" },
          ],
        },
        items
      )
    ).toEqual([
      "「线上调试」第 2 条转发规则（(?=x)）：浏览器不支持该正则写法",
      "「Current」pages：没有合法域名",
      "「线上调试」规则文本：有语法错误",
      "第 1 条请求头规则：header 名不合法",
    ]);
  });
});
