// 字符串整体作为一个词法单元匹配，注释、空白、逗号的处理都不会伸进字符串里。
// 没有结尾引号时一直匹配到文本末尾：否则会从后面每个引号重新尝试，长文本要卡很久
const STRING = '"[^"\\\\]*(?:\\\\[\\s\\S][^"\\\\]*)*(?:"|\\\\?$)';
const COMMENT_OR_SPACE_REG = new RegExp(
  `(${STRING})|\\/\\/[^\\r\\n]*|\\/\\*[\\s\\S]*?(?:\\*\\/|$)|\\s+`,
  'g'
);
const COMMAS_REG = new RegExp(`(${STRING})|,[\\s,]*([}\\]]|$)?`, 'g');

/**
 * 把带注释、尾逗号的规则文本转成标准 JSON。
 * 只动字符串之外的内容：字符串里的空格、逗号、// 都是规则的一部分
 * （如 "Bearer xxx"、"a.com/??a.js,/b.js"），必须原样保留。
 */
export function JSONC2JSON(jsonc: string): string {
  return jsonc
    .replace(COMMENT_OR_SPACE_REG, (_match, str?: string) =>
      // 字符串里直接敲进去的换行在 JSON 里不合法，去掉它（与旧版一致）
      str === undefined ? ' ' : str.replace(/[\r\n\t]+/g, '')
    )
    .replace(COMMAS_REG, (_match, str?: string, close?: string) =>
      str ?? close ?? ','
    )
    .trim();
}

export function JSON_Parse(json: string, cb: (error: object | boolean, json?: object) => void): void {
  try {
    cb(false, JSON.parse(json));
  } catch (e) {
    cb(e as object);
  }
}
