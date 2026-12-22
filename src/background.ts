import {
  EMPTY_STRING,
  JSONC_CONFIG,
  JSON_CONFIG,
  DISABLED,
  CLEAR_CACHE_ENABLED,
  CORS_ENABLED_STORAGE_KEY,
  ACTIVE_KEYS,
  USE_CHROME_STORAGE_SYNC_FN,
  GREY_ICON_PATH,
  BLUE_ICON_PATH,
  ALL_URLS,
  MILLISECONDS_PER_WEEK,
  MCP_ENABLED_STORAGE_KEY,
} from "./constants";
import { BadgeText, Enabled, IconBackgroundColor } from "./enums";
import { ChromeStorageManager } from "./chrome-storage";
import { resolveActiveGroups } from "./active-groups";
import {
  createRedirectResolver,
  createRequestMatcher,
  type GroupConfig,
} from "./declarative-net-request";
import {
  isDeclarativeNetRequestAvailable,
  updateDeclarativeNetRequestRules,
} from "./dynamic-rules";
import { setMcpBridgeEnabled } from "./mcp-bridge";
import {
  getLastRuleApplyResult,
  registerRuleApplier,
  type RuleApplyResult,
} from "./rule-status";

const STORAGE_AREA = USE_CHROME_STORAGE_SYNC_FN ? "sync" : "local";
const csmInstance = new ChromeStorageManager({
  useChromeStorageSyncFn: USE_CHROME_STORAGE_SYNC_FN,
});

// 运行时状态，由 reloadAndApplyRules 从存储整体刷新
let parseError: boolean = false;
let corsEnabled: boolean = true;
let clearCacheEnabled: boolean = true;
let clearRunning: boolean = false;
// DISABLED 存储位：值为 Enabled.YES 表示开关处于开启状态
let switchState: Enabled = Enabled.YES;
// 当前生效的规则分组（默认分组 + 所有已启用分组）
let activeGroups: GroupConfig[] = [];
// 判断一个请求是否会被当前规则处理，用于按需清缓存
let matchesActiveRule: (url: string) => boolean = () => false;
// 按当前规则算出一个请求会被转去哪些地址，清缓存时连同目标站点一起清
let resolveRedirects: (url: string) => string[] = () => [];

function isEnabled(): boolean {
  return switchState !== Enabled.NO;
}

/**
 * 应用规则并根据结果刷新错误状态。
 */
async function applyRules(): Promise<RuleApplyResult | null> {
  if (!isDeclarativeNetRequestAvailable()) {
    return null;
  }
  const result = await updateDeclarativeNetRequestRules(
    activeGroups,
    !isEnabled(),
    corsEnabled
  );
  parseError = !result.ok;
  setIcon();
  return result;
}

/**
 * 从存储重新读取全部相关状态后应用规则。启动、存储变化、MCP 写入后都走这里，
 * 返回值说明规则是否真的生效。
 */
async function reloadAndApplyRules(): Promise<RuleApplyResult> {
  const result = await csmInstance.get<Record<string, unknown>>({
    [JSONC_CONFIG]: {},
    [JSON_CONFIG]: {},
    [ACTIVE_KEYS]: ["0"],
    [DISABLED]: Enabled.YES,
    [CLEAR_CACHE_ENABLED]: Enabled.YES,
    [CORS_ENABLED_STORAGE_KEY]: Enabled.YES,
  });
  switchState = result[DISABLED] as Enabled;
  clearCacheEnabled = result[CLEAR_CACHE_ENABLED] === Enabled.YES;
  corsEnabled = result[CORS_ENABLED_STORAGE_KEY] === Enabled.YES;
  activeGroups = resolveActiveGroups(
    result[JSONC_CONFIG],
    result[JSON_CONFIG],
    result[ACTIVE_KEYS]
  );
  matchesActiveRule = createRequestMatcher(activeGroups);
  resolveRedirects = createRedirectResolver(activeGroups);
  const applied = await applyRules();
  if (applied) return applied;
  setIcon();
  return {
    ok: false,
    ruleCount: 0,
    skipped: [],
    error: "declarativeNetRequest 不可用",
  };
}

function reloadAndLogErrors(): Promise<unknown> {
  return reloadAndApplyRules().catch((error) => {
    console.error("[XSwitch] 读取配置失败", error);
  });
}

registerRuleApplier(reloadAndApplyRules);

// 启动时应用一次规则；面板查询规则状态时要等它完成
const initialApply = reloadAndLogErrors();

// 会影响规则或图标的存储项；主题、正在编辑的分组、MCP 备份等变化不需要重新应用
const RULE_STORAGE_KEYS = [
  JSONC_CONFIG,
  JSON_CONFIG,
  ACTIVE_KEYS,
  DISABLED,
  CLEAR_CACHE_ENABLED,
  CORS_ENABLED_STORAGE_KEY,
];

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== STORAGE_AREA) return;
  if (changes[MCP_ENABLED_STORAGE_KEY]) {
    setMcpBridgeEnabled(changes[MCP_ENABLED_STORAGE_KEY].newValue !== Enabled.NO);
  }
  if (RULE_STORAGE_KEYS.some((key) => key in changes)) {
    void reloadAndLogErrors();
  }
});

csmInstance.get(
  { [MCP_ENABLED_STORAGE_KEY]: Enabled.YES },
  (result: any) => {
    setMcpBridgeEnabled(result[MCP_ENABLED_STORAGE_KEY] === Enabled.YES);
  }
);

function setBadgeAndBackgroundColor(
  text: string | number,
  color: string
): void {
  chrome.action.setBadgeText({
    text: EMPTY_STRING + text,
  });
  chrome.action.setBadgeBackgroundColor({
    color,
  });
}

function setActionIcon(enabled: boolean): void {
  try {
    chrome.action.setIcon({ path: enabled ? BLUE_ICON_PATH : GREY_ICON_PATH });
  } catch {
    // 忽略设置图标失败
  }
}

/** 图标角标上显示的规则数：转发规则 + 请求头规则 + dev 映射 */
function countActiveRules(): number {
  const total = activeGroups.reduce(
    (sum, group) =>
      sum +
      (group.proxy?.length || 0) +
      (group.headers?.length || 0) +
      (group.dev?.length || 0),
    0
  );
  // 只算真正生效的：被跳过的规则不计入（一条 dev 映射展开的多条浏览器规则只算一次）
  const skipped = new Set(
    (getLastRuleApplyResult()?.skipped || [])
      .filter((item) => ["proxy", "headers", "dev"].includes(item.kind))
      .map((item) => `${item.group}/${item.kind}/${item.index}`)
  );
  return Math.max(0, total - skipped.size);
}

function setActionTitle(title: string): void {
  try {
    chrome.action.setTitle({ title });
  } catch {
    // 忽略设置标题失败
  }
}

function setIcon(): void {
  const enabled = isEnabled();
  // 开启时蓝色图标，关闭时灰色图标
  setActionIcon(enabled && !parseError);

  if (parseError) {
    setBadgeAndBackgroundColor(BadgeText.ERROR, IconBackgroundColor.ERROR);
    setActionTitle("XSwitch：规则未能生效，请打开面板查看原因");
    return;
  }

  if (enabled) {
    // 有规则被跳过时用警示色，悬停标题说明数量，面板里能看到具体原因
    const skippedCount = getLastRuleApplyResult()?.skipped.length || 0;
    setBadgeAndBackgroundColor(
      countActiveRules(),
      skippedCount > 0 ? IconBackgroundColor.ERROR : IconBackgroundColor.ON
    );
    setActionTitle(
      skippedCount > 0
        ? `XSwitch：有 ${skippedCount} 条规则未生效，请打开面板查看原因`
        : "XSwitch"
    );
  } else {
    setBadgeAndBackgroundColor(BadgeText.OFF, IconBackgroundColor.OFF);
    setActionTitle("XSwitch（已关闭）");
  }
}

// ---------------------------------------------------------------------------
// 编辑器 URL 自动补全支持
//
// 通过非阻塞的 webRequest 观察器收集近期访问过的 js/css/json(p) URL，
// 供 popup 编辑器的自动补全使用（响应 { action: "getUrls" } 消息）。
// 该缓存仅存于内存中，Service Worker 重启后自动重建。
// ---------------------------------------------------------------------------
const MAX_CACHED_URLS = 200;
const RESOURCE_URL_REG = /https?:\/\/.*\.(js|css|json|jsonp)/i;
const recentUrls: string[] = [];

function recordUrl(url: string): void {
  if (!url || !RESOURCE_URL_REG.test(url) || recentUrls.indexOf(url) > -1) {
    return;
  }
  recentUrls.push(url);
  if (recentUrls.length > MAX_CACHED_URLS) {
    recentUrls.shift();
  }
}

// 「启用清除缓存」打开时，只在请求命中了当前规则时才清缓存，保证被转发的资源
// 不被旧缓存顶替。只清命中请求所在站点和规则的目标站点：不加 origins 的话，
// 浏览器里所有网站一周内的缓存都会被清掉。
// clearRunning 防止并发重入，最小间隔避免同一页面的一批请求反复触发。
const CLEAR_CACHE_MIN_INTERVAL = 1000;
const lastClearCacheAt = new Map<string, number>();

/** 只收 http(s) 站点：file:// 等的 origin 是 "null"，会让整次清理失败 */
function webOrigin(url: string): string | null {
  try {
    const { origin, protocol } = new URL(url);
    return /^https?:$/.test(protocol) ? origin : null;
  } catch {
    return null;
  }
}

function clearCache(url: string): void {
  const origin = webOrigin(url) ?? url;
  const now = Date.now();
  if (
    clearRunning ||
    now - (lastClearCacheAt.get(origin) ?? 0) < CLEAR_CACHE_MIN_INTERVAL
  ) {
    return;
  }
  const origins = [
    ...new Set(
      [url, ...resolveRedirects(url)]
        .map(webOrigin)
        .filter((item): item is string => item !== null)
    ),
  ];
  if (origins.length === 0) return;
  lastClearCacheAt.set(origin, now);
  clearRunning = true;
  chrome.browsingData.removeCache(
    {
      since: now - MILLISECONDS_PER_WEEK,
      origins: origins as [string, ...string[]],
    },
    () => {
      void chrome.runtime.lastError;
      clearRunning = false;
    }
  );
}

try {
  if (chrome.webRequest?.onBeforeRequest) {
    chrome.webRequest.onBeforeRequest.addListener(
      // 只观察请求、不拦截，所以不返回 BlockingResponse
      (details): undefined => {
        recordUrl(details.url);
        if (
          isEnabled() &&
          clearCacheEnabled &&
          matchesActiveRule(details.url)
        ) {
          clearCache(details.url);
        }
      },
      { urls: [ALL_URLS] }
    );
  }
} catch {
  // webRequest 不可用时静默降级，自动补全仅少了历史 URL 建议
}

chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
  if (request && request.action === "getUrls") {
    sendResponse({ urls: recentUrls.slice() });
  }
  if (request && request.action === "getRuleStatus") {
    // 后台刚被这条消息唤醒时规则还没应用完，等结果出来再答复
    void initialApply.then(() =>
      sendResponse({ status: getLastRuleApplyResult() })
    );
    return true;
  }
  return false;
});
