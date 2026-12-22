/**
 * Dev 映射：把一个线上页面的前端资源整体换成本地 dev server（Vite 等），
 * 让本地改动无需部署就能在真实域名、真实登录态下看到效果（含热更新）。
 *
 * 一条映射会展开成 5 条 declarativeNetRequest 规则：
 *  1. 线上入口脚本 → 加载器（重放 dev server index.html 里的模块脚本）
 *  2. 线上样式表 → 空样式表（否则会与 dev 注入的样式叠加）
 *  3. 线上域名下的 dev 路径（/src、/@vite、/node_modules…）→ dev server
 *  4. dev server 的响应补 CORS 头（覆盖所有资源类型，仅对该页面生效）
 *  5. 去掉线上页面的 CSP 响应头（否则 localhost 脚本会被拦截）
 */

export interface DevMapping {
  /** 线上页面地址，只取 origin，例如 https://app.example.com */
  page: string;
  /** 本地 dev server 地址，可带 base 路径，例如 http://localhost:5173/ */
  server: string;
  /** 线上入口脚本的路径正则（相对 origin，以 / 开头） */
  entry?: string;
  /** 需要换成空样式表的线上样式表路径正则（相对 origin，以 / 开头） */
  styles?: string;
}

export interface NormalizedDevMapping {
  page: string;
  server: string;
  pageOrigin: string;
  pageHost: string;
  serverOrigin: string;
  /** dev server 的 base 路径，始终以 / 开头和结尾 */
  serverBase: string;
  entry: string;
  styles: string;
}

/** 默认匹配任意层级 assets 目录下的脚本/样式（Vite 等构建工具的默认产物位置） */
export const DEFAULT_DEV_ENTRY = "/(?:[^?#]*/)?assets/[^/?#]+\\.js";
export const DEFAULT_DEV_STYLES = "/(?:[^?#]*/)?assets/[^/?#]+\\.css";

/** dev server 以根相对路径暴露的资源前缀 */
const DEV_PATH_PREFIXES = [
  "src/",
  "@vite/",
  "@id/",
  "@fs/",
  "node_modules/",
  "@react-refresh",
];

export const DEV_RULE_ID_START = 5000;
const RULES_PER_MAPPING = 5;

/** 由规则 id 反推它属于第几条 dev 映射 */
export function devMappingIndexOfRule(ruleId: number): number {
  return Math.floor((ruleId - DEV_RULE_ID_START) / RULES_PER_MAPPING);
}

type RuleResourceType = `${chrome.declarativeNetRequest.ResourceType}`;

const SUBRESOURCE_TYPES: RuleResourceType[] = [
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

const DEV_ASSET_TYPES: RuleResourceType[] = [
  "stylesheet",
  "script",
  "image",
  "font",
  "object",
  "media",
  "other",
];

function escapeRe2Literal(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseHttpUrl(value: unknown, field: string): URL {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`dev.${field} 必须是非空字符串`);
  }
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error(`dev.${field} 不是合法的 URL: ${value}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`dev.${field} 只支持 http/https: ${value}`);
  }
  return url;
}

function parsePathPattern(
  value: unknown,
  field: string,
  fallback: string
): string {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string") {
    throw new Error(`dev.${field} 必须是字符串`);
  }
  if (!value.startsWith("/")) {
    throw new Error(`dev.${field} 必须是以 / 开头的路径正则: ${value}`);
  }
  try {
    new RegExp(value);
  } catch {
    throw new Error(`dev.${field} 不是合法的正则: ${value}`);
  }
  return value;
}

/**
 * 校验并规范化一条 dev 映射；非法输入抛出带字段名的错误，便于直接反馈给人或 AI。
 */
export function normalizeDevMapping(input: unknown): NormalizedDevMapping {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("dev 的每一项必须是 { page, server } 对象");
  }
  const raw = input as Record<string, unknown>;
  const page = parseHttpUrl(raw.page, "page");
  const server = parseHttpUrl(raw.server, "server");
  if (page.origin === server.origin) {
    throw new Error("dev.page 与 dev.server 不能是同一个 origin");
  }
  let serverBase = server.pathname || "/";
  if (!serverBase.endsWith("/")) serverBase += "/";

  return {
    page: page.origin,
    server: server.origin + serverBase,
    pageOrigin: page.origin,
    pageHost: page.hostname,
    serverOrigin: server.origin,
    serverBase,
    entry: parsePathPattern(raw.entry, "entry", DEFAULT_DEV_ENTRY),
    styles: parsePathPattern(raw.styles, "styles", DEFAULT_DEV_STYLES),
  };
}

/**
 * 在线上页面里执行的加载器：读取 dev server 的 index.html，
 * 把其中的模块脚本（HMR 客户端、框架预置脚本、应用入口）按原顺序重放。
 * 不依赖具体框架，React 的 refresh preamble 也会被一并带上。
 */
export function buildDevLoaderSource(serverUrl: string): string {
  const origin = new URL(serverUrl).origin;
  return [
    // 包在 async 函数里：入口不是模块脚本（如 webpack 产物）时顶层 await 是语法错误
    "(async()=>{",
    `const S=${JSON.stringify(serverUrl)},O=${JSON.stringify(origin)};`,
    "if(!window.__xswitch_dev__){",
    'const st=window.__xswitch_dev__={server:S,status:"loading"};',
    "try{",
    "const html=await (await fetch(S)).text();",
    'const doc=new DOMParser().parseFromString(html,"text/html");',
    'for(const s of doc.querySelectorAll("script[type=module]")){',
    'const src=s.getAttribute("src");',
    "if(src){await import(new URL(src,S).href);}",
    "else{",
    "const code=s.textContent.replace(/(from\\s*|import\\s*\\(?\\s*)([\"'])\\//g,(m,a,q)=>a+q+O+\"/\");",
    'await import(URL.createObjectURL(new Blob([code],{type:"text/javascript"})));',
    "}}",
    'st.status="ready";',
    "}catch(e){",
    'st.status="error";st.error=String(e);',
    'console.error("[XSwitch] 无法从 dev server 加载: "+S+"。请确认 dev server 已启动，且浏览器允许该页面访问本地网络。",e);',
    "}}",
    "})();",
  ].join("");
}

/**
 * 线上样式表的替身：一张空样式表。
 * 用重定向而不是 block，页面里就不会出现 net::ERR_BLOCKED_BY_CLIENT 报错，
 * <link> 的 load 事件也照常触发（block 触发的是 error）。
 */
export const DEV_EMPTY_STYLESHEET_URL =
  "data:text/css;charset=utf-8," +
  encodeURIComponent("/* XSwitch: 线上样式表已由本地 dev server 接管 */");

export function buildDevLoaderUrl(serverUrl: string): string {
  return (
    "data:text/javascript;charset=utf-8," +
    encodeURIComponent(buildDevLoaderSource(serverUrl))
  );
}

/**
 * 把 dev 映射展开成 declarativeNetRequest 规则。
 * 非法映射会被跳过并写入 skipped，不影响其他映射。
 */
export function generateDevRules(
  mappings: unknown[] | undefined,
  skipped?: Array<{ kind: "dev"; index: number; reason: string }>
): chrome.declarativeNetRequest.Rule[] {
  const rules: chrome.declarativeNetRequest.Rule[] = [];
  if (!Array.isArray(mappings)) return rules;

  mappings.forEach((input, index) => {
    let m: NormalizedDevMapping;
    try {
      m = normalizeDevMapping(input);
    } catch (error) {
      skipped?.push({
        kind: "dev",
        index,
        reason: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    const base = DEV_RULE_ID_START + index * RULES_PER_MAPPING;
    const pageRe = "^" + escapeRe2Literal(m.pageOrigin);
    const devPaths = DEV_PATH_PREFIXES.map(escapeRe2Literal).join("|");

    rules.push(
      {
        id: base,
        priority: 2,
        action: {
          type: "redirect",
          redirect: { url: buildDevLoaderUrl(m.server) },
        },
        condition: { regexFilter: pageRe + m.entry, resourceTypes: ["script"] },
      },
      {
        id: base + 1,
        priority: 2,
        action: {
          type: "redirect",
          redirect: { url: DEV_EMPTY_STYLESHEET_URL },
        },
        condition: {
          regexFilter: pageRe + m.styles,
          resourceTypes: ["stylesheet"],
        },
      },
      {
        id: base + 2,
        priority: 2,
        action: {
          type: "redirect",
          redirect: {
            regexSubstitution: m.serverOrigin + m.serverBase + "\\1",
          },
        },
        condition: {
          regexFilter:
            pageRe + escapeRe2Literal(m.serverBase) + `((?:${devPaths}).*)`,
          resourceTypes: DEV_ASSET_TYPES,
        },
      },
      {
        id: base + 3,
        priority: 2,
        action: {
          type: "modifyHeaders",
          responseHeaders: [
            {
              header: "access-control-allow-origin",
              operation: "set",
              value: "*",
            },
            {
              header: "access-control-allow-methods",
              operation: "set",
              value: "*",
            },
            {
              header: "access-control-allow-headers",
              operation: "set",
              value: "*",
            },
          ],
        },
        condition: {
          regexFilter: "^" + escapeRe2Literal(m.serverOrigin) + "/",
          initiatorDomains: [m.pageHost],
          resourceTypes: SUBRESOURCE_TYPES,
        },
      },
      {
        id: base + 4,
        priority: 2,
        action: {
          type: "modifyHeaders",
          responseHeaders: [
            { header: "content-security-policy", operation: "remove" },
            {
              header: "content-security-policy-report-only",
              operation: "remove",
            },
          ],
        },
        condition: {
          regexFilter: pageRe + "/",
          resourceTypes: ["main_frame", "sub_frame"],
        },
      }
    );
  });

  return rules as chrome.declarativeNetRequest.Rule[];
}
