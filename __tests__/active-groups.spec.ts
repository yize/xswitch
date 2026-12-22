import { describe, expect, it } from "vitest";
import { resolveActiveGroups } from "../src/active-groups";

describe("resolveActiveGroups", () => {
  it("以规则原文为准，不受旧版本解析结果影响", () => {
    const jsonc = {
      0: '{ "headers": [{ "match": "a", "request": { "Authorization": "Bearer x" } }] }',
    };
    const staleJson = {
      0: { headers: [{ match: "a", request: { Authorization: "Bearerx" } }] },
    };
    expect(resolveActiveGroups(jsonc, staleJson, ["0"])[0].headers).toEqual([
      { match: "a", request: { Authorization: "Bearer x" } },
    ]);
  });

  it("只取默认分组和已启用的分组，默认分组总在最前", () => {
    const jsonc = { 0: "{}", 1: "{}", 2: "{}" };
    const ids = (keys: unknown) =>
      resolveActiveGroups(jsonc, {}, keys).map((group) => group.id);
    expect(ids(["2"])).toEqual(["0", "2"]);
    expect(ids(["1", "0", "gone"])).toEqual(["0", "1"]);
    expect(ids(undefined)).toEqual(["0"]);
  });

  it("文本有语法错误时标记出来，空文本不算错误", () => {
    const groups = resolveActiveGroups(
      { 0: "", 1: "{ broken", 2: "[]", 3: "// 只有注释" },
      {},
      ["1", "2", "3"]
    );
    expect(groups.map((group) => Boolean(group.invalid))).toEqual([
      false,
      true,
      true,
      false,
    ]);
  });

  it("取不到原文时退回到解析好的配置", () => {
    expect(
      resolveActiveGroups({}, { 0: { proxy: [["a", "b"]] } }, ["0"])[0].proxy
    ).toEqual([["a", "b"]]);
  });
});
