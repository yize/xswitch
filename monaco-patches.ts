import type { Plugin } from "vite";

/**
 * 构建时修补 monaco-editor 的已知问题。monaco 升级后要修补的源码对不上时直接报错，
 * 提醒确认上游是否已经修好：修好了就删掉对应补丁，没修好就按新源码调整。
 */

const CONTIGUOUS_TOKENS_EDITING =
  /monaco-editor\/esm\/vs\/editor\/common\/tokens\/contiguousTokensEditing\.js$/;

// 往空行插入文字时，monaco 0.58 保留「空行」标记不变；这一行随后被拼到上一行时
// 按长度 0 计算，记录的长度比实际文字短，会报 Token length and text length do not match!
// （例如全选后输入括号或引号，括号会补在最后一个空行上）。
// 改成「未知」：读取时按实际长度给默认样式，分词器随后重新计算这一行。
const INSERT_INTO_EMPTY_LINE = `    static insert(lineTokens, chIndex, textLength) {
        if (lineTokens === null || lineTokens === EMPTY_LINE_TOKENS) {
            // nothing to do
            return lineTokens;
        }`;
const INSERT_INTO_EMPTY_LINE_FIXED = `    static insert(lineTokens, chIndex, textLength) {
        if (lineTokens === null || lineTokens === EMPTY_LINE_TOKENS) {
            // xswitch: 空行插入文字后不再是空行，标成未知，由分词器重新计算
            return lineTokens === EMPTY_LINE_TOKENS && textLength > 0 ? null : lineTokens;
        }`;

export function patchContiguousTokensEditing(code: string): string {
  if (!code.includes(INSERT_INTO_EMPTY_LINE)) {
    throw new Error(
      "monaco-patches: contiguousTokensEditing.js 已变化，请确认 monaco 是否已修复空行插入时的分词长度问题，再更新或删除这个补丁"
    );
  }
  return code.replace(INSERT_INTO_EMPTY_LINE, INSERT_INTO_EMPTY_LINE_FIXED);
}

function transformMonaco(code: string, id: string) {
  if (!CONTIGUOUS_TOKENS_EDITING.test(id.split("?")[0])) return null;
  return { code: patchContiguousTokensEditing(code), map: null };
}

export function monacoPatches(): Plugin {
  return {
    name: "xswitch-monaco-patches",
    enforce: "pre",
    // 开发模式下 monaco 会被预打包，预打包不走这里的 transform，要单独挂一份
    config: () => ({
      optimizeDeps: {
        rolldownOptions: {
          plugins: [{ name: "xswitch-monaco-patches", transform: transformMonaco }],
        },
      },
    }),
    transform: transformMonaco,
  };
}
