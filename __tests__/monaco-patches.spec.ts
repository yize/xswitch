import { describe, expect, it } from "vitest";
import { patchContiguousTokensEditing } from "../monaco-patches";

// 模块路径写成 string 类型：monaco 的深层模块没有类型声明，运行时照常经过补丁插件
const load = (path: string): Promise<any> => import(path);

const codec = {
  encodeLanguageId: () => 1,
  decodeLanguageId: () => "json",
};

describe("monaco 空行插入后的分词长度", () => {
  it("空行插入文字再拼到上一行后，记录的长度和实际文字一致", async () => {
    const { ContiguousTokensStore } = await load(
      "monaco-editor/editor/common/tokens/contiguousTokensStore.js"
    );
    const { errorHandler } = await load("monaco-editor/base/common/errors.js");
    const errors: unknown[] = [];
    errorHandler.unexpectedErrorHandler = (error: unknown) => errors.push(error);

    // 两行文本 "{" 和 ""，和默认规则文本以空行结尾的情况一样
    const store = new ContiguousTokensStore(codec);
    store.setTokens("json", 0, 1, new Uint32Array([1, 1 << 15]), false);
    store.setTokens("json", 1, 0, null, false);
    // 全选后输入括号：先在末尾空行补上 "}"
    store.acceptEdit(
      { startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 1 },
      0,
      1
    );
    // 再把选中的内容换成 "p"，两行合成一行 "{p}"
    store.acceptEdit(
      { startLineNumber: 1, startColumn: 2, endLineNumber: 2, endColumn: 1 },
      0,
      1
    );
    const tokens = store.getTokens("json", 0, "{p}");

    expect(errors).toEqual([]);
    expect(tokens.getEndOffset(tokens.getCount() - 1)).toBe(3);
  });

  it("monaco 源码变了时构建报错，提醒复查补丁", () => {
    expect(() => patchContiguousTokensEditing("export class X {}")).toThrow(
      /contiguousTokensEditing\.js 已变化/
    );
  });
});
