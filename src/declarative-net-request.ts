import { REG } from "./constants";
import {
  devMappingIndexOfRule,
  generateDevRules,
  normalizeDevMapping,
} from "./dev-mapping";
import {
  recordRuleApplyResult,
  type RuleApplyResult,
  type SkippedRule,
} from "./rule-status";

interface IForwardConfig {
  proxy?: string[][];
  cors?: string[];
  dev?: unknown[];
  headers?: unknown[];
}

/**
 * 一个规则分组的生效配置。pages 存在时，该分组的转发、CORS、请求头规则
 * 只对这些域名的页面发起的请求生效。
 */
export interface GroupConfig extends IForwardConfig {
  id?: string;
  pages?: unknown;
}

interface RuleEntry {
  rule: chrome.declarativeNetRequest.Rule;
  kind: SkippedRule["kind"];
  index: number;
  pattern?: string;
  group?: string;
}

type RuleResourceType = `${chrome.declarativeNetRequest.ResourceType}`;

const ALL_RESOURCE_TYPES: RuleResourceType[] = [
  "main_frame",
  "sub_frame",
  "stylesheet",
  "script",
  "image",
  "font",
  "object",
  "xmlhttprequest",
  "ping",
  "csp_report",
  "media",
  "websocket",
  "other",
];

/**
 * CORS 响应头需要覆盖所有子资源类型：带 crossorigin 的 <script>/<link>、
 * 模块脚本、字体等同样走 CORS 校验，只覆盖 XHR 会让这些资源在转发到本地后被拦截。
 */
const CORS_RESOURCE_TYPES: RuleResourceType[] = [
  "stylesheet",
  "script",
  "image",
  "font",
  "object",
  "xmlhttprequest",
  "ping",
  "media",
  "websocket",
  "other",
];

const HEADER_NAME_REG = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

/**
 * 判断一条规则的 from 是否是正则规则（而非纯字符串匹配）。
 * 与 forward.matchUrl 保持一致：含有 \ [ ] ( ) * $ ^ 之一即视为正则。
 */
function isRegexRule(pattern: string): boolean {
  return REG.FORWARD.test(pattern);
}

/**
 * 转义 RE2 正则元字符，使字符串按字面量匹配。
 */
function escapeRe2Literal(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 校验正则是否可被引擎编译。用 JS RegExp 作为近似校验，
 * 目的是提前过滤掉明显非法的规则，避免整批规则被 DNR 拒绝。
 */
function isValidRegex(pattern: string): boolean {
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

/**
 * 将原始模式转换为 RE2 兼容的 regexFilter。
 *
 * - 纯字符串规则：整体转义为字面量，保持"子串匹配"语义。
 * - 正则规则：按 JS 正则原样传递，仅把 XSwitch 约定的 `??`
 *   组合加载标记转义成字面量 `\?\?`（与旧 forward 逻辑一致）。
 */
function convertToRe2Pattern(pattern: string): string {
  if (isRegexRule(pattern)) {
    return pattern.replace(/\?\?/g, "\\?\\?");
  }
  return escapeRe2Literal(pattern);
}

/**
 * 将目标 URL 转换为 RE2 兼容的替换模式。
 * DNR 的 regexSubstitution 用 \1..\9 引用捕获组，且 \ 需要转义。
 */
function convertToRe2Substitution(targetUrl: string): string {
  return targetUrl
    .replace(/\\/g, "\\\\") // 先转义字面量反斜杠
    .replace(/\$(\d)/g, "\\$1"); // 再把 $1..$9 转成 \1..\9
}

/**
 * 判断一条转发规则的输出是否仍会命中它自己、并且继续被改写。
 *
 * 浏览器在每次重定向后都会用新地址重新匹配全部规则，这类规则会无限重定向
 * （例如 a.com/api → a.com/api/v2），请求被挂起、地址不断变长。
 * 正则规则无法穷举输入，这里用空串和占位符代入捕获组得到"一次改写后的地址"，
 * 再对它应用一次规则：地址还在变化才算死循环；再次改写结果不变（如把
 * a.com/(x|y)/z 统一指向 a.com/x/z）属于稳定状态，不会循环。
 */
export function isSelfMatchingRule(from: string, to: string): boolean {
  if (!isRegexRule(from)) {
    return to !== from && to.includes(from);
  }
  let regex: RegExp;
  try {
    regex = new RegExp(convertToRe2Pattern(from), "i");
  } catch {
    return false;
  }
  // 只保留 $1..$9 的捕获组含义，其余 $ 一律按字面量处理
  const replacement = to.replace(/\$(?!\d)/g, "$$$$");
  return ["", "x"].some((sample) => {
    const once = to.replace(/\$(\d)/g, sample);
    return regex.test(once) && once.replace(regex, replacement) !== once;
  });
}

function escapeRe2Class(ch: string): string {
  return /[\\\]^-]/.test(ch) ? "\\" + ch : ch;
}

/**
 * 纯字符串规则的替换结果里仍包含匹配串时（如 a.js → a.json、/api → /dev/api），
 * 直接生成的规则会无限重定向。这里给匹配串加上"后面不是已替换过的后缀 /
 * 前面不是已替换过的前缀"的限定，让它只替换一次，与旧版行为一致。
 * RE2 没有前瞻，所以用字符类把"不等于某段文字"逐位展开，并把多吃掉的字符原样放回。
 * 无法安全处理时返回 null。
 */
export function buildGuardedLiteralRedirect(
  from: string,
  to: string
): { regexFilter: string; regexSubstitution: string } | null {
  const at = to.indexOf(from);
  if (at < 0 || to === from) return null;
  const prefix = to.slice(0, at);
  const suffix = to.slice(at + from.length);
  const target = to.replace(/\\/g, "\\\\");
  const alternatives: string[] = [];
  let regexFilter: string;
  let regexSubstitution: string;

  if (suffix) {
    for (let i = 0; i < suffix.length; i += 1) {
      const matched = escapeRe2Literal(suffix.slice(0, i));
      alternatives.push(`${matched}[^${escapeRe2Class(suffix[i])}]`, `${matched}$`);
    }
    regexFilter = `${escapeRe2Literal(from)}(${alternatives.join("|")})`;
    regexSubstitution = `${target}\\1`;
  } else {
    for (let j = 1; j <= prefix.length; j += 1) {
      const rest = escapeRe2Literal(prefix.slice(j));
      alternatives.push(`[^${escapeRe2Class(prefix[j - 1])}]${rest}`, `^${rest}`);
    }
    regexFilter = `(${alternatives.join("|")})${escapeRe2Literal(from)}`;
    regexSubstitution = `\\1${target}`;
  }

  // 用几个样例模拟浏览器的反复匹配，确认确实会停下来（重叠等极端情况直接放弃）
  let regex: RegExp;
  try {
    regex = new RegExp(regexFilter, "i");
  } catch {
    return null;
  }
  const replacement = suffix
    ? to.replace(/\$/g, "$$$$") + "$1"
    : "$1" + to.replace(/\$/g, "$$$$");
  const settles = [from, `q${from}q`, `https://h/${from}?z=1`].every((sample) => {
    let url = sample;
    for (let round = 0; round < 8; round += 1) {
      if (!regex.test(url)) return true;
      url = url.replace(regex, replacement);
    }
    return false;
  });
  return settles ? { regexFilter, regexSubstitution } : null;
}

/**
 * 把分组的 pages 解析成域名列表。
 * 返回 undefined 表示不限定页面；返回空数组表示写了 pages 但没有一项合法，
 * 调用方应当跳过该分组的规则，而不是让它们退化成对所有页面生效。
 */
export function resolvePageHosts(pages: unknown): string[] | undefined {
  if (pages === undefined || pages === null) return undefined;
  const list = Array.isArray(pages) ? pages : [pages];
  const hosts: string[] = [];
  list.forEach((item) => {
    if (typeof item !== "string") return;
    let host = item.trim().toLowerCase();
    if (!host) return;
    if (host.includes("://")) {
      try {
        host = new URL(host).hostname;
      } catch {
        return;
      }
    } else {
      host = host.split("/")[0].replace(/:\d+$/, "");
    }
    if (/^[a-z0-9.-]+$/.test(host) && !hosts.includes(host)) hosts.push(host);
  });
  return hosts;
}

function scopeCondition(
  condition: Record<string, unknown>,
  hosts: string[] | undefined
): Record<string, unknown> {
  return hosts && hosts.length > 0
    ? { ...condition, initiatorDomains: hosts }
    : condition;
}

/**
 * 将代理规则转换为 declarativeNetRequest 规则。
 * 非法正则、会无限重定向的规则会被跳过（而不是导致整批规则失效）。
 */
export function generateProxyRules(
  config: IForwardConfig,
  skipped?: SkippedRule[]
): chrome.declarativeNetRequest.Rule[] {
  return buildProxyEntries(config, skipped).map((entry) => entry.rule);
}

function buildProxyEntries(
  config: IForwardConfig,
  skipped?: SkippedRule[],
  hosts?: string[]
): RuleEntry[] {
  const rules: RuleEntry[] = [];
  let ruleId = 1;

  if (config.proxy && config.proxy.length > 0) {
    config.proxy.forEach((rule, index) => {
      // rule[1] 必须是字符串才是一条有效的转发规则
      if (!rule || !rule[0] || typeof rule[1] !== "string") {
        return;
      }

      let regexFilter = convertToRe2Pattern(rule[0]);
      let regexSubstitution = convertToRe2Substitution(rule[1]);

      if (!isValidRegex(regexFilter)) {
        console.warn(`[XSwitch] Skip invalid proxy rule: ${rule[0]}`);
        skipped?.push({
          kind: "proxy",
          index,
          pattern: rule[0],
          reason: "正则语法错误",
        });
        return;
      }

      const guarded =
        !isRegexRule(rule[0]) && isSelfMatchingRule(rule[0], rule[1])
          ? buildGuardedLiteralRedirect(rule[0], rule[1])
          : null;
      if (guarded) {
        regexFilter = guarded.regexFilter;
        regexSubstitution = guarded.regexSubstitution;
      } else if (isSelfMatchingRule(rule[0], rule[1])) {
        console.warn(`[XSwitch] Skip self-matching proxy rule: ${rule[0]}`);
        skipped?.push({
          kind: "proxy",
          index,
          pattern: rule[0],
          reason:
            "替换后的地址仍会命中这条规则，会无限重定向。请让匹配串更具体，或让替换结果不再包含匹配串",
        });
        return;
      }

      rules.push({
        kind: "proxy",
        index,
        pattern: rule[0],
        rule: {
          id: ruleId++,
          priority: 1,
          action: {
            type: "redirect",
            redirect: {
              regexSubstitution,
            },
          },
          condition: scopeCondition(
            { regexFilter, resourceTypes: ALL_RESOURCE_TYPES },
            hosts
          ),
        } as chrome.declarativeNetRequest.Rule,
      });
    });
  }

  return rules;
}

/**
 * 将 CORS 规则转换为 declarativeNetRequest 规则
 */
export function generateCorsRules(
  config: IForwardConfig
): chrome.declarativeNetRequest.Rule[] {
  return buildCorsEntries(config).map((entry) => entry.rule);
}

function buildCorsEntries(
  config: IForwardConfig,
  skipped?: SkippedRule[],
  hosts?: string[]
): RuleEntry[] {
  const rules: RuleEntry[] = [];
  let ruleId = 1000; // 使用不同的 ID 范围

  if (config.cors && config.cors.length > 0) {
    config.cors.forEach((domain, index) => {
      if (!domain || typeof domain !== "string") {
        return;
      }

      // 纯域名按域名锚定匹配；带正则元字符的写法（如 (.*).b.com）按正则匹配。
      let match: Record<string, unknown>;
      if (isRegexRule(domain)) {
        const regexFilter = convertToRe2Pattern(domain);
        if (!isValidRegex(regexFilter)) {
          skipped?.push({
            kind: "cors",
            index,
            pattern: domain,
            reason: "正则语法错误",
          });
          return;
        }
        match = { regexFilter };
      } else {
        match = { urlFilter: `||${domain}` };
      }

      // 添加 CORS 响应头规则
      rules.push({
        kind: "cors",
        index,
        pattern: domain,
        rule: {
          id: ruleId++,
          priority: 1,
          action: {
            type: "modifyHeaders",
            responseHeaders: [
              {
                header: "access-control-allow-origin",
                operation: "set",
                value: "*",
              },
              {
                header: "access-control-allow-credentials",
                operation: "set",
                value: "true",
              },
              {
                header: "access-control-allow-methods",
                operation: "set",
                value: "*",
              },
              {
                // 用通配符覆盖任意自定义请求头（非凭证请求下有效；
                // 带 credentials 的请求浏览器仍要求显式头列表，DNR 无法动态回显）。
                header: "access-control-allow-headers",
                operation: "set",
                value: "*",
              },
            ],
          },
          condition: scopeCondition(
            { ...match, resourceTypes: CORS_RESOURCE_TYPES },
            hosts
          ),
        } as chrome.declarativeNetRequest.Rule,
      });
    });
  }

  return rules;
}

type HeaderOperation =
  | { header: string; operation: "set"; value: string }
  | { header: string; operation: "remove" };

function parseHeaderMap(value: unknown, field: string): HeaderOperation[] {
  if (value === undefined || value === null) return [];
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`headers.${field} 必须是 { 头名: 值 } 对象`);
  }
  return Object.entries(value as Record<string, unknown>).map(
    ([name, headerValue]) => {
      if (!HEADER_NAME_REG.test(name)) {
        throw new Error(`headers.${field} 里的头名不合法: ${name}`);
      }
      if (headerValue === null) {
        return { header: name, operation: "remove" as const };
      }
      if (typeof headerValue !== "string") {
        throw new Error(
          `headers.${field}.${name} 必须是字符串，或用 null 表示删除该头`
        );
      }
      return { header: name, operation: "set" as const, value: headerValue };
    }
  );
}

/**
 * 校验一条请求头规则并返回规范化结果；非法输入抛出带字段名的错误。
 * 形如 { match, request?: { 头名: 值 | null }, response?: { ... } }，
 * match 的写法与转发规则的匹配串一致（子串或正则）。
 */
export function normalizeHeaderRule(input: unknown): {
  match: string;
  request: HeaderOperation[];
  response: HeaderOperation[];
} {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("headers 的每一项必须是 { match, request, response } 对象");
  }
  const raw = input as Record<string, unknown>;
  if (typeof raw.match !== "string" || !raw.match) {
    throw new Error("headers.match 必须是非空字符串");
  }
  if (!isValidRegex(convertToRe2Pattern(raw.match))) {
    throw new Error(`headers.match 不是合法的正则: ${raw.match}`);
  }
  const request = parseHeaderMap(raw.request, "request");
  const response = parseHeaderMap(raw.response, "response");
  if (request.length === 0 && response.length === 0) {
    throw new Error("headers 的每一项至少要设置一个 request 或 response 头");
  }
  return { match: raw.match, request, response };
}

/**
 * 将请求头规则转换为 declarativeNetRequest 规则。
 * 典型用途：转发到本地后浏览器会丢弃 Authorization，用它给目标请求补上。
 */
export function generateHeaderRules(
  config: IForwardConfig,
  skipped?: SkippedRule[]
): chrome.declarativeNetRequest.Rule[] {
  return buildHeaderEntries(config, skipped).map((entry) => entry.rule);
}

function buildHeaderEntries(
  config: IForwardConfig,
  skipped?: SkippedRule[],
  hosts?: string[]
): RuleEntry[] {
  const rules: RuleEntry[] = [];
  let ruleId = 2000;
  if (!Array.isArray(config.headers)) return rules;

  config.headers.forEach((input, index) => {
    let normalized: ReturnType<typeof normalizeHeaderRule>;
    try {
      normalized = normalizeHeaderRule(input);
    } catch (error) {
      skipped?.push({
        kind: "headers",
        index,
        reason: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    rules.push({
      kind: "headers",
      index,
      pattern: normalized.match,
      rule: {
        id: ruleId++,
        priority: 1,
        action: {
          type: "modifyHeaders",
          ...(normalized.request.length > 0
            ? { requestHeaders: normalized.request }
            : {}),
          ...(normalized.response.length > 0
            ? { responseHeaders: normalized.response }
            : {}),
        },
        condition: scopeCondition(
          {
            regexFilter: convertToRe2Pattern(normalized.match),
            resourceTypes: ALL_RESOURCE_TYPES,
          },
          hosts
        ),
      } as chrome.declarativeNetRequest.Rule,
    });
  });
  return rules;
}

/**
 * 把所有生效分组展开成规则条目，并统一分配 id。
 */
function buildEntries(
  groups: GroupConfig[],
  corsEnabled: boolean,
  skipped: SkippedRule[]
): RuleEntry[] {
  const entries: RuleEntry[] = [];

  groups.forEach((group) => {
    const groupSkipped: SkippedRule[] = [];
    const groupEntries: RuleEntry[] = [];
    const hosts = resolvePageHosts(group.pages);

    if (hosts && hosts.length === 0) {
      // 写了 pages 但没有合法域名：宁可不生效，也不能退化成对所有页面生效
      groupSkipped.push({
        kind: "pages",
        index: 0,
        reason:
          "pages 里没有合法的域名，该分组的转发、CORS、请求头规则均未生效",
      });
    } else {
      groupEntries.push(
        ...buildProxyEntries(group, groupSkipped, hosts),
        ...(corsEnabled ? buildCorsEntries(group, groupSkipped, hosts) : []),
        ...buildHeaderEntries(group, groupSkipped, hosts)
      );
    }

    const devSkipped: Array<{ kind: "dev"; index: number; reason: string }> =
      [];
    generateDevRules(group.dev, devSkipped).forEach((rule) => {
      groupEntries.push({
        rule,
        kind: "dev",
        index: devMappingIndexOfRule(rule.id),
      });
    });
    groupSkipped.push(...devSkipped);

    groupEntries.forEach((entry) => {
      entry.group = group.id;
      entries.push(entry);
    });
    groupSkipped.forEach((item) => {
      skipped.push(group.id === undefined ? item : { ...item, group: group.id });
    });
  });

  // 各类规则在生成时各自编号，合并后统一重排，保证 id 全局唯一
  entries.forEach((entry, position) => {
    entry.rule.id = position + 1;
  });
  return entries;
}

/**
 * 生成"这个请求是否会被当前规则处理"的判断函数。
 * 用于只在真正命中规则时才清缓存，而不是对所有网站的所有请求都清。
 */
export function createRequestMatcher(
  groups: GroupConfig[]
): (url: string) => boolean {
  const literals: string[] = [];
  const regexes: RegExp[] = [];
  const origins: string[] = [];

  const addPattern = (pattern: unknown) => {
    if (typeof pattern !== "string" || !pattern) return;
    if (!isRegexRule(pattern)) {
      literals.push(pattern);
      return;
    }
    try {
      regexes.push(new RegExp(convertToRe2Pattern(pattern), "i"));
    } catch {
      // 非法正则本来就不会生效
    }
  };

  groups.forEach((group) => {
    (group.proxy || []).forEach((rule) => {
      if (rule && typeof rule[1] === "string") addPattern(rule[0]);
    });
    (Array.isArray(group.headers) ? group.headers : []).forEach((item) => {
      addPattern((item as { match?: unknown } | null)?.match);
    });
    (Array.isArray(group.dev) ? group.dev : []).forEach((item) => {
      try {
        const mapping = normalizeDevMapping(item);
        origins.push(mapping.pageOrigin + "/", mapping.serverOrigin + "/");
      } catch {
        // 非法映射本来就不会生效
      }
    });
  });

  if (literals.length + regexes.length + origins.length === 0) {
    return () => false;
  }
  return (url: string) =>
    origins.some((origin) => url.startsWith(origin)) ||
    literals.some((literal) => url.includes(literal)) ||
    regexes.some((regex) => regex.test(url));
}

/**
 * 清除现有规则（原子操作，走同一串行队列）
 */
export function removeDeclarativeNetRequestRules(): Promise<boolean> {
  return enqueueUpdate(async () => {
    try {
      const removeRuleIds = await getAllRuleIds();
      if (removeRuleIds.length > 0) {
        await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds });
      }
      return true;
    } catch (error) {
      console.error("[XSwitch] Failed to remove dynamic rules:", error);
      return false;
    }
  });
}

// 串行化所有动态规则更新，避免 init 与 storage.onChanged 并发触发时
// 出现「先后两次 remove/add 交错，导致 id 冲突」的问题。
let updateQueue: Promise<unknown> = Promise.resolve();

function enqueueUpdate<T>(task: () => Promise<T>): Promise<T> {
  const result = updateQueue.then(task, task);
  // 无论成功失败都让队列继续，避免链被 reject 卡死
  updateQueue = result.catch(() => undefined);
  return result;
}

/**
 * 逐条确认正则能被浏览器的 RE2 引擎接受。
 * JS 能编译但 RE2 不支持的写法（前瞻、反向引用等）会让整批更新失败，
 * 所以在提交前先剔除并记录原因，保证其余规则照常生效。
 */
async function dropUnsupportedRegexRules(
  entries: RuleEntry[],
  skipped: SkippedRule[]
): Promise<RuleEntry[]> {
  const dnr = chrome.declarativeNetRequest;
  if (typeof dnr.isRegexSupported !== "function") return entries;

  const kept: RuleEntry[] = [];
  for (const entry of entries) {
    const regex = entry.rule.condition.regexFilter;
    if (!regex) {
      kept.push(entry);
      continue;
    }
    try {
      const result = await dnr.isRegexSupported({ regex });
      if (result.isSupported) {
        kept.push(entry);
        continue;
      }
      skipped.push({
        kind: entry.kind,
        index: entry.index,
        pattern: entry.pattern,
        ...(entry.group === undefined ? {} : { group: entry.group }),
        reason:
          result.reason === "memoryLimitExceeded"
            ? "正则过于复杂，超出浏览器限制"
            : "浏览器不支持该正则写法（如前瞻、反向引用）",
      });
    } catch {
      kept.push(entry);
    }
  }
  return kept;
}

/**
 * 更新 declarativeNetRequest 规则。
 * 删除旧规则与添加新规则合并为一次原子 updateDynamicRules 调用，
 * 并通过串行队列保证多次更新不会并发冲突。
 * @param groups 生效的规则分组；也接受单个配置对象
 * @returns 规则生效结果：是否成功、生效条数、被跳过的规则及原因
 */
export function updateDeclarativeNetRequestRules(
  groups: GroupConfig[] | GroupConfig,
  disabled: boolean,
  corsEnabled: boolean = true
): Promise<RuleApplyResult> {
  const groupList = Array.isArray(groups) ? groups : [groups];
  return enqueueUpdate(async () => {
    const skipped: SkippedRule[] = [];
    let result: RuleApplyResult;
    try {
      const removeRuleIds = await getAllRuleIds();

      let entries: RuleEntry[] = [];
      if (!disabled) {
        entries = await dropUnsupportedRegexRules(
          buildEntries(groupList, corsEnabled, skipped),
          skipped
        );
      }
      const addRules = entries.map((entry) => entry.rule);

      // Chrome 会先应用 removeRuleIds 再应用 addRules，单次调用即可避免 id 冲突
      if (removeRuleIds.length > 0 || addRules.length > 0) {
        await chrome.declarativeNetRequest.updateDynamicRules({
          removeRuleIds,
          addRules,
        });
      }
      result = { ok: true, ruleCount: addRules.length, skipped };
    } catch (error) {
      console.error(
        "[XSwitch] Failed to update declarativeNetRequest rules:",
        error
      );
      result = {
        ok: false,
        ruleCount: 0,
        skipped,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    recordRuleApplyResult(result);
    return result;
  });
}

/**
 * 获取所有动态规则 ID
 */
async function getAllRuleIds(): Promise<number[]> {
  try {
    const rules = await chrome.declarativeNetRequest.getDynamicRules();
    return rules.map((rule) => rule.id);
  } catch (error) {
    console.error("[XSwitch] Failed to get dynamic rules:", error);
    return [];
  }
}

/**
 * 检查 declarativeNetRequest 是否可用
 */
export function isDeclarativeNetRequestAvailable(): boolean {
  return (
    typeof chrome !== "undefined" &&
    typeof chrome.declarativeNetRequest !== "undefined"
  );
}
