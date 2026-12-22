/**
 * MCP 写规则时用到的规则文本处理：解析分组的 JSONC、校验并整理各类规则、
 * 在保留注释和格式的前提下改写 JSONC 里的数组字段。
 */
import { applyEdits, modify, parse } from "jsonc-parser";
import { JSONC2JSON, JSON_Parse } from "./utils";
import {
  DEFAULT_DEV_ENTRY,
  DEFAULT_DEV_STYLES,
  normalizeDevMapping,
  type DevMapping,
} from "./dev-mapping";
import {
  normalizeHeaderRule,
  resolvePageHosts,
} from "./declarative-net-request";

const JSONC_FORMATTING_OPTIONS = {
  insertSpaces: true,
  tabSize: 2,
  eol: "\n",
};

export interface HeaderRule {
  match: string;
  request?: Record<string, string | null>;
  response?: Record<string, string | null>;
}

export interface RuleConfig {
  proxy: Array<[string, string]>;
  cors: string[];
  dev: DevMapping[];
  headers: HeaderRule[];
  pages: string[];
}

export function parseRuleConfig(jsonc: string): RuleConfig {
  let parsed: unknown;
  JSON_Parse(JSONC2JSON(jsonc || "{}"), (error, value) => {
    if (!error) parsed = value;
  });

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("规则 JSONC 无法解析，请先修正规则内容");
  }

  const value = parsed as Record<string, unknown>;
  const proxy = value.proxy ?? [];
  const cors = value.cors ?? [];
  assertProxy(proxy);
  assertCors(cors);
  return {
    proxy,
    cors,
    dev: cleanDevMappings(value.dev ?? []),
    headers: cleanHeaderRules(value.headers ?? []),
    pages: cleanPages(value.pages ?? []),
  };
}

// 末尾换行跟原文保持一致：凭空加一个换行会让面板以为文件末尾被改过，
// 和用户正在末尾输入的内容合并不上
function keepTrailingNewline(original: string, updated: string): string {
  const wanted = original === "" || /\n$/.test(original);
  if (wanted && !updated.endsWith("\n")) return `${updated}\n`;
  return updated;
}

export function updateJsoncArray(
  jsonc: string,
  property: "proxy" | "cors" | "dev" | "headers" | "pages",
  value: Array<[string, string]> | string[] | DevMapping[] | HeaderRule[]
): string {
  const parsed = parse(jsonc, [], { allowTrailingComma: true }) as
    | Record<string, unknown>
    | undefined;
  const current = parsed?.[property];
  if (!Array.isArray(current)) {
    const edits = modify(jsonc, [property], value, {
      formattingOptions: JSONC_FORMATTING_OPTIONS,
    });
    const updated = applyEdits(jsonc, edits);
    return keepTrailingNewline(jsonc, updated);
  }

  let updated = jsonc;
  const sharedLength = Math.min(current.length, value.length);
  for (let index = 0; index < sharedLength; index += 1) {
    updated = applyEdits(
      updated,
      modify(updated, [property, index], value[index], {
        formattingOptions: JSONC_FORMATTING_OPTIONS,
      })
    );
  }
  for (let index = current.length - 1; index >= value.length; index -= 1) {
    updated = applyEdits(
      updated,
      modify(updated, [property, index], undefined, {
        formattingOptions: JSONC_FORMATTING_OPTIONS,
      })
    );
  }
  for (let index = sharedLength; index < value.length; index += 1) {
    updated = applyEdits(
      updated,
      modify(updated, [property, index], value[index], {
        formattingOptions: JSONC_FORMATTING_OPTIONS,
        isArrayInsertion: true,
      })
    );
  }
  return keepTrailingNewline(jsonc, updated);
}

export function assertProxy(value: unknown): asserts value is Array<[string, string]> {
  if (
    !Array.isArray(value) ||
    !value.every(
      (item) =>
        Array.isArray(item) &&
        item.length === 2 &&
        item.every((part) => typeof part === "string")
    )
  ) {
    throw new Error("proxy 必须是由 [匹配字符串, 替换字符串] 组成的数组");
  }
}

export function assertCors(value: unknown): asserts value is string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error("cors 必须是字符串数组");
  }
}

/**
 * 校验 dev 映射并整理成写入规则文本的最小形态（只保留用户显式给出的可选项）。
 */
export function cleanDevMappings(value: unknown): DevMapping[] {
  if (!Array.isArray(value)) {
    throw new Error("dev 必须是由 { page, server } 对象组成的数组");
  }
  return value.map((item) => {
    const normalized = normalizeDevMapping(item);
    const mapping: DevMapping = {
      page: normalized.page,
      server: normalized.server,
    };
    if (normalized.entry !== DEFAULT_DEV_ENTRY) mapping.entry = normalized.entry;
    if (normalized.styles !== DEFAULT_DEV_STYLES) {
      mapping.styles = normalized.styles;
    }
    return mapping;
  });
}

/**
 * 校验请求头规则，并只保留用户实际设置的部分。
 */
export function cleanHeaderRules(value: unknown): HeaderRule[] {
  if (!Array.isArray(value)) {
    throw new Error("headers 必须是由 { match, request, response } 对象组成的数组");
  }
  return value.map((item) => {
    const normalized = normalizeHeaderRule(item);
    const toMap = (operations: typeof normalized.request) =>
      Object.fromEntries(
        operations.map((operation) => [
          operation.header,
          operation.operation === "set" ? operation.value : null,
        ])
      );
    const rule: HeaderRule = { match: normalized.match };
    if (normalized.request.length > 0) rule.request = toMap(normalized.request);
    if (normalized.response.length > 0) {
      rule.response = toMap(normalized.response);
    }
    return rule;
  });
}

/**
 * 校验 pages：每一项都必须能解析出域名，否则直接报错而不是悄悄丢弃。
 */
export function cleanPages(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error("pages 必须是域名字符串数组");
  }
  value.forEach((item) => {
    if (resolvePageHosts([item])?.length !== 1) {
      throw new Error(`pages 里的域名不合法: ${item}`);
    }
  });
  return value as string[];
}
