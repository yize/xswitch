import {
  EMPTY_STRING,
  JSON_CONFIG,
  DISABLED,
  CLEAR_CACHE_ENABLED,
  CORS_ENABLED_STORAGE_KEY,
  PROXY_STORAGE_KEY,
  CORS_STORAGE,
  ACTIVE_KEYS,
  USE_CHROME_STORAGE_SYNC_FN,
  GREY_ICON_PATH,
  BLUE_ICON_PATH,
  ALL_URLS,
  MILLISECONDS_PER_WEEK,
  MCP_ENABLED_STORAGE_KEY,
} from "./constants";
import { BadgeText, Enabled, IconBackgroundColor } from "./enums";
import { ChromeStorageManager, getChecked } from "./chrome-storage";
import {
  createRequestMatcher,
  updateDeclarativeNetRequestRules,
  isDeclarativeNetRequestAvailable,
  type GroupConfig,
} from "./declarative-net-request";
import { setMcpBridgeEnabled } from "./mcp-bridge";
import {
  getLastRuleApplyResult,
  registerRuleApplier,
  type RuleApplyResult,
} from "./rule-status";

const csmInstance = new ChromeStorageManager({
  useChromeStorageSyncFn: USE_CHROME_STORAGE_SYNC_FN,
});

// 运行时状态（此前借助 forward 单例保存，现直接用模块级变量）
let parseError: boolean = false;
let corsEnabled: boolean = true;
let clearCacheEnabled: boolean = true;
let clearRunning: boolean = false;
// DISABLED 存储位：值为 Enabled.YES 表示开关处于开启状态
let switchState: Enabled = Enabled.YES;
let jsonActiveKeys: string[] = ["0"];
let conf: StorageJSON = {
  0: {
    [PROXY_STORAGE_KEY]: [],
    [CORS_STORAGE]: [],
  },
};
// 当前生效的规则分组（默认分组 + 所有已启用分组）
let activeGroups: GroupConfig[] = [];
// 判断一个请求是否会被当前规则处理，用于按需清缓存
let matchesActiveRule: (url: string) => boolean = () => false;

const DEV_STORAGE_KEY = "dev";
const HEADERS_STORAGE_KEY = "headers";
const PAGES_STORAGE_KEY = "pages";

interface SingleConfig {
  [PROXY_STORAGE_KEY]: Array<[]>;
  [CORS_STORAGE]: string[];
}

interface StorageJSON {
  0: SingleConfig;
  [key: string]: any;
}

function isEnabled(): boolean {
  return switchState !== Enabled.NO;
}

/**
 * 取出默认分组与所有已启用分组的配置。每个分组保持独立，
 * 这样分组级的 pages 限定和"哪条规则没生效"的定位都能对应回分组。
 */
function getActiveGroups(config: StorageJSON): GroupConfig[] {
  const keys = ["0", ...jsonActiveKeys.filter((key) => key !== "0")];
  const groups: GroupConfig[] = [];
  keys.forEach((key: string) => {
    const group = config?.[key];
    if (!group || typeof group !== "object") return;
    groups.push({
      id: key,
      proxy: Array.isArray(group[PROXY_STORAGE_KEY])
        ? group[PROXY_STORAGE_KEY]
        : [],
      cors: Array.isArray(group[CORS_STORAGE]) ? group[CORS_STORAGE] : [],
      dev: Array.isArray(group[DEV_STORAGE_KEY]) ? group[DEV_STORAGE_KEY] : [],
      headers: Array.isArray(group[HEADERS_STORAGE_KEY])
        ? group[HEADERS_STORAGE_KEY]
        : [],
      pages: group[PAGES_STORAGE_KEY],
    });
  });
  return groups;
}

function setActiveGroups(groups: GroupConfig[]): void {
  activeGroups = groups;
  matchesActiveRule = createRequestMatcher(groups);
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
 * 从存储重新读取全部相关状态后应用规则。
 * 供 MCP 桥接在写入后同步确认"规则是否真的生效"。
 */
async function reloadAndApplyRules(): Promise<RuleApplyResult> {
  const result = await csmInstance.get({
    [JSON_CONFIG]: {
      0: {
        [PROXY_STORAGE_KEY]: [],
        [CORS_STORAGE]: [],
      },
    },
    [ACTIVE_KEYS]: ["0"],
    [DISABLED]: Enabled.YES,
    [CORS_ENABLED_STORAGE_KEY]: Enabled.YES,
  });
  jsonActiveKeys = result[ACTIVE_KEYS] || ["0"];
  switchState = result[DISABLED];
  corsEnabled = result[CORS_ENABLED_STORAGE_KEY] === Enabled.YES;
  if (result[JSON_CONFIG]) {
    conf = result[JSON_CONFIG];
    setActiveGroups(getActiveGroups(conf));
  }
  return (
    (await applyRules()) ?? {
      ok: false,
      ruleCount: 0,
      skipped: [],
      error: "declarativeNetRequest 不可用",
    }
  );
}

registerRuleApplier(reloadAndApplyRules);

// 初始化：读取配置并计算生效配置
csmInstance.get(
  {
    [JSON_CONFIG]: {
      0: {
        [PROXY_STORAGE_KEY]: [],
        [CORS_STORAGE]: [],
      },
    },
    [ACTIVE_KEYS]: ["0"],
  },
  (result: any) => {
    jsonActiveKeys = result[ACTIVE_KEYS] || ["0"];
    if (result && result[JSON_CONFIG]) {
      conf = result[JSON_CONFIG];
      setActiveGroups(getActiveGroups(conf));
    } else {
      setActiveGroups([]);
      parseError = false;
    }
  }
);

// 初始化：读取开关与选项状态
csmInstance.get(
  {
    [DISABLED]: Enabled.YES,
    [CLEAR_CACHE_ENABLED]: Enabled.YES,
    [CORS_ENABLED_STORAGE_KEY]: Enabled.YES,
  },
  (result: any) => {
    switchState = result[DISABLED];
    clearCacheEnabled = result[CLEAR_CACHE_ENABLED] === Enabled.YES;
    corsEnabled = result[CORS_ENABLED_STORAGE_KEY] === Enabled.YES;
    setIcon();
  }
);

chrome.storage.onChanged.addListener((changes) => {
  if (changes[ACTIVE_KEYS]) {
    jsonActiveKeys = changes[ACTIVE_KEYS].newValue as string[];
  }

  if (changes[DISABLED]) {
    switchState = changes[DISABLED].newValue as Enabled;
  }

  if (changes[CLEAR_CACHE_ENABLED]) {
    clearCacheEnabled = changes[CLEAR_CACHE_ENABLED].newValue === Enabled.YES;
  }

  if (changes[CORS_ENABLED_STORAGE_KEY]) {
    corsEnabled = changes[CORS_ENABLED_STORAGE_KEY].newValue === Enabled.YES;
  }

  if (changes[MCP_ENABLED_STORAGE_KEY]) {
    setMcpBridgeEnabled(changes[MCP_ENABLED_STORAGE_KEY].newValue === Enabled.YES);
  }

  csmInstance.get(
    {
      [JSON_CONFIG]: {
        0: {
          [PROXY_STORAGE_KEY]: [],
          [CORS_STORAGE]: [],
        },
      },
    },
    (result: any) => {
      if (result && result[JSON_CONFIG]) {
        conf = result[JSON_CONFIG];
        setActiveGroups(getActiveGroups(conf));
      }
      applyRules();
    }
  );
});

csmInstance.get(
  { [MCP_ENABLED_STORAGE_KEY]: Enabled.YES },
  (result: any) => {
    setMcpBridgeEnabled(result[MCP_ENABLED_STORAGE_KEY] === Enabled.YES);
  }
);

// 启动时应用一次规则
csmInstance.get(
  {
    [JSON_CONFIG]: {
      0: {
        [PROXY_STORAGE_KEY]: [],
        [CORS_STORAGE]: [],
      },
    },
  },
  async (result: any) => {
    if (result && result[JSON_CONFIG]) {
      conf = result[JSON_CONFIG];
      setActiveGroups(getActiveGroups(conf));
    }
    switchState = (await getChecked()) as Enabled;
    applyRules();
  }
);

function setBadgeAndBackgroundColor(
  text: string | number,
  color: string
): void {
  // 兼容 Manifest V3: browserAction -> action
  const action = (chrome as any).action || (chrome as any).browserAction;
  action.setBadgeText({
    text: EMPTY_STRING + text,
  });
  action.setBadgeBackgroundColor({
    color,
  });
}

function setActionIcon(enabled: boolean): void {
  // 兼容 Manifest V3: browserAction -> action
  const action = (chrome as any).action || (chrome as any).browserAction;
  try {
    action.setIcon({ path: enabled ? BLUE_ICON_PATH : GREY_ICON_PATH });
  } catch {
    // 忽略设置图标失败
  }
}

/** 图标角标上显示的规则数：转发规则 + 请求头规则 + dev 映射 */
function countActiveRules(): number {
  return activeGroups.reduce(
    (total, group) =>
      total +
      (group.proxy?.length || 0) +
      (group.headers?.length || 0) +
      (group.dev?.length || 0),
    0
  );
}

function setActionTitle(title: string): void {
  const action = (chrome as any).action || (chrome as any).browserAction;
  try {
    action.setTitle({ title });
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
// 不被旧缓存顶替。此前对所有网站的每个请求都清，会让全部站点失去缓存并占用 CPU。
// clearRunning 防止并发重入，最小间隔避免同一页面的一批请求反复触发。
const CLEAR_CACHE_MIN_INTERVAL = 1000;
let lastClearCacheAt = 0;

function clearCache(): void {
  const now = Date.now();
  if (clearRunning || now - lastClearCacheAt < CLEAR_CACHE_MIN_INTERVAL) {
    return;
  }
  lastClearCacheAt = now;
  clearRunning = true;
  const oneWeekAgo = Date.now() - MILLISECONDS_PER_WEEK;
  chrome.browsingData.removeCache({ since: oneWeekAgo }, () => {
    clearRunning = false;
  });
}

try {
  const webRequest = (chrome as any).webRequest;
  if (webRequest && webRequest.onBeforeRequest) {
    webRequest.onBeforeRequest.addListener(
      (details: { url: string }) => {
        recordUrl(details.url);
        if (
          isEnabled() &&
          clearCacheEnabled &&
          matchesActiveRule(details.url)
        ) {
          clearCache();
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
    sendResponse({ status: getLastRuleApplyResult() });
  }
  return true;
});

// check when extension is loaded
setIcon();
