/**
 * 从存储内容算出当前生效的规则分组。
 */
import type { GroupConfig } from "./declarative-net-request";
import { JSONC2JSON, JSON_Parse } from "./utils";

const INVALID_TEXT = "规则文本有语法错误，该分组的规则均未生效";

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * 直接解析规则原文，而不是用存储里解析好的那份：那份是保存当时的版本解析的，
 * 升级后仍会留着旧版解析器的错误结果，直到用户再次编辑这个分组。
 * 只有取不到原文（很早期的存储格式）时才退回到解析好的那份。
 */
function readGroup(
  jsonc: unknown,
  json: unknown
): Record<string, unknown> | string {
  if (typeof jsonc !== "string") return isObject(json) ? json : {};
  const text = JSONC2JSON(jsonc);
  if (!text) return {};
  let parsed: unknown;
  JSON_Parse(text, (error, value) => {
    if (!error) parsed = value;
  });
  return isObject(parsed) ? parsed : INVALID_TEXT;
}

function asArray(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

/**
 * 取出默认分组与所有已启用分组的配置。每个分组保持独立，
 * 这样分组级的 pages 限定和"哪条规则没生效"的定位都能对应回分组。
 */
export function resolveActiveGroups(
  jsoncByGroup: unknown,
  jsonByGroup: unknown,
  activeKeys: unknown
): GroupConfig[] {
  const jsonc = isObject(jsoncByGroup) ? jsoncByGroup : {};
  const json = isObject(jsonByGroup) ? jsonByGroup : {};
  const keys = new Set<string>(["0", ...asArray(activeKeys)]);

  return [...keys]
    .filter((id) => id in jsonc || id in json)
    .map((id) => {
      const group = readGroup(jsonc[id], json[id]);
      if (typeof group === "string") return { id, invalid: group };
      return {
        id,
        proxy: asArray(group.proxy),
        cors: asArray(group.cors),
        dev: asArray(group.dev),
        headers: asArray(group.headers),
        pages: group.pages,
      };
    });
}
