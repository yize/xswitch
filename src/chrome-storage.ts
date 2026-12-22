import {
  JSONC_CONFIG,
  JSON_CONFIG,
  DISABLED,
  CLEAR_CACHE_ENABLED,
  CORS_ENABLED_STORAGE_KEY,
  TAB_LIST,
  EDITING_CONFIG_KEY,
  ACTIVE_KEYS,
  USE_CHROME_STORAGE_SYNC_FN,
  SYNC_STORAGE_DATA_HAS_BEEN_MIGARATED_TO_LOCAL,
  THEME_MODE_STORAGE_KEY,
  MCP_ENABLED_STORAGE_KEY,
  DEFAULT_DATA,
} from "./constants";
import { JSONC2JSON, JSON_Parse } from "./utils";
import { mergeText } from "./text-merge";
import { Enabled, ThemeMode } from "./enums";

/** 规则分组（popup 上的标签页）。id "0" 是始终存在的默认分组。 */
export interface ConfigItem {
  id: string;
  name: string;
  active: boolean;
}

/** 按分组 id 存放的规则：JSONC 原文 / 解析后的 JSON（解析失败存空字符串） */
type JsoncByGroup = Record<string, string>;
type JsonByGroup = Record<string, object | string>;

/**
 * 早期版本把整份配置存成一个字符串，后来才改成按分组存；
 * 读到字符串时按旧格式处理。
 */
type MaybeLegacy<T> = T | string;

interface ConfigStorage {
  [JSONC_CONFIG]: string | undefined;
}
interface OptionsStorage {
  [CLEAR_CACHE_ENABLED]: string;
  [CORS_ENABLED_STORAGE_KEY]: string;
  [MCP_ENABLED_STORAGE_KEY]: string;
}
export interface OptionsInput {
  clearCacheEnabled?: boolean;
  corsEnabled?: boolean;
  mcpEnabled?: boolean;
}

interface ChromeStorageManagerProps {
  useChromeStorageSyncFn: boolean;
}
export class ChromeStorageManager {
  private storageFn: chrome.storage.StorageArea;

  constructor(props: ChromeStorageManagerProps) {
    /**
     **  More details: https://developer.chrome.com/extensions/storage
     **
     **  Property limit between storage.sync and storage.local in QUOTA_BYTES:
     **  QUOTA_BYTES_PER_ITEM prop in storage.sync is 8,192 and
     **  QUOTA_BYTES prop in storage.sync is 102,400,
     **  which indicates the maximum total amount (in bytes) of data that can be stored in sync storage.sync.
     **  Updates that would cause this limit to be exceeded fail immediately and set runtime.lastError.
     **
     **  QUOTA_BYTES prop in storage.local is 5,242,880,
     **  which indicates the maximum amount (in bytes) of data that can be stored in local storage,
     **  as measured by the JSON stringification of every value plus every key's length.
     */
    this.storageFn = props.useChromeStorageSyncFn
      ? chrome.storage.sync
      : chrome.storage.local;
  }

  /**
   * 传对象时：键为要读的字段、值为缺省值，返回值与缺省值同构。
   * 传字符串时：只读这一个字段，不存在则为 undefined。
   */
  get<K extends string>(key: K): Promise<Partial<Record<K, unknown>>>;
  get<T extends object>(defaults: T, callback?: (result: T) => void): Promise<T>;
  get(
    keyOrDefaults: string | object,
    callback?: (result: any) => void
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      this.storageFn.get(keyOrDefaults as any, (result) => {
        if (chrome.runtime.lastError) {
          reject(chrome.runtime.lastError);
        } else {
          resolve(result);
          if (callback) callback(result);
        }
      });
    });
  }

  set<T extends object>(obj: T, callback?: (result: T) => void): Promise<T> {
    return new Promise((resolve, reject) => {
      this.storageFn.set(obj, () => {
        if (chrome.runtime.lastError) {
          reject(chrome.runtime.lastError);
        } else {
          resolve(obj);
          if (callback) callback(obj);
        }
      });
    });
  }
}

const csmInstance = new ChromeStorageManager({
  useChromeStorageSyncFn: USE_CHROME_STORAGE_SYNC_FN, // we can also make this option configurable
});

const STORAGE_LOCK = "xswitch-rules";
let localQueue: Promise<unknown> = Promise.resolve();

/**
 * 串行执行对规则的"先读后写"。面板和后台（AI 通过 MCP 写入）在不同页面里，
 * 各自读出整份规则、改一处再整份写回；不加锁的话，一方的写入会把另一方
 * 刚写的内容盖掉。Web Locks 在同一扩展的所有页面间共享。
 * 锁不可重入：持锁期间只能调用不加锁的版本（如 writeImportedRules）。
 */
export function withStorageLock<T>(task: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (locks) return locks.request(STORAGE_LOCK, task);
  // 没有 Web Locks 的环境（单元测试）退化为本页面内排队
  const run = localQueue.then(task, task);
  localQueue = run.catch(() => undefined);
  return run;
}

function defaultConfigItems(): ConfigItem[] {
  return [{ id: "0", name: "Current", active: true }];
}

function asGroupMap<T>(value: MaybeLegacy<Record<string, T>>): Record<string, T> {
  return typeof value === "string" ? {} : value;
}

/**
 * 兼容 chrome.storage.sync 历史数据的逻辑
 */
async function checkAndSyncHistorialSyncStorageDataToLocal(): Promise<void> {
  const { [SYNC_STORAGE_DATA_HAS_BEEN_MIGARATED_TO_LOCAL]: flag } =
    await csmInstance.get({
      [SYNC_STORAGE_DATA_HAS_BEEN_MIGARATED_TO_LOCAL]: { migarated: false },
    });
  if (flag.migarated) return;

  const hisData = await new Promise<{
    [JSONC_CONFIG]: MaybeLegacy<JsoncByGroup> | null;
    [JSON_CONFIG]: MaybeLegacy<JsonByGroup>;
    [TAB_LIST]: ConfigItem[];
    [ACTIVE_KEYS]: string[];
  }>((resolve, reject) => {
    chrome.storage.sync.get(
      {
        [JSONC_CONFIG]: null,
        [JSON_CONFIG]: {},
        [TAB_LIST]: defaultConfigItems(),
        [ACTIVE_KEYS]: ["0"],
      },
      (data) => {
        // 读取失败时不能当成"没有历史数据"，留到下次启动再迁移
        if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
        else resolve(data as any);
      }
    );
  });
  const migrated = {
    [SYNC_STORAGE_DATA_HAS_BEEN_MIGARATED_TO_LOCAL]: { migarated: true },
  };
  const hisJsonc = hisData[JSONC_CONFIG];
  if (hisJsonc === null) {
    // 没有历史数据（全新安装）：只记下标记，不写缺省值，
    // 否则会覆盖用户或 AI 在安装后头一两秒里写入的配置
    await csmInstance.set(migrated);
    return;
  }
  // 更早的版本把整份配置存成一个字符串，归到默认分组
  const jsoncByGroup =
    typeof hisJsonc === "string" ? { 0: hisJsonc } : hisJsonc;
  const jsonByGroup = asGroupMap(hisData[JSON_CONFIG]);
  const stash: { [JSONC_CONFIG]: JsoncByGroup; [JSON_CONFIG]: JsonByGroup } = {
    [JSONC_CONFIG]: {},
    [JSON_CONFIG]: {},
  };
  hisData[TAB_LIST].forEach((tab) => {
    stash[JSONC_CONFIG][tab.id] = jsoncByGroup[tab.id];
    stash[JSON_CONFIG][tab.id] = jsonByGroup[tab.id];
  });

  await csmInstance.set({
    ...migrated,
    ...hisData,
    ...stash,
  });
}

withStorageLock(checkAndSyncHistorialSyncStorageDataToLocal).catch((error) => {
  console.error("[XSwitch] 迁移 storage.sync 历史数据失败", error);
});

export async function getConfig(
  editingConfigKey: string
): Promise<ConfigStorage> {
  const result = await csmInstance.get<{
    [JSONC_CONFIG]: MaybeLegacy<JsoncByGroup>;
  }>({ [JSONC_CONFIG]: { 0: "" } });
  const jsonc = result[JSONC_CONFIG];
  return {
    [JSONC_CONFIG]:
      typeof jsonc === "string" ? jsonc : jsonc[editingConfigKey],
  };
}

export async function getActiveKeys(): Promise<string[]> {
  const result = await csmInstance.get({ [ACTIVE_KEYS]: ["0"] });
  return result[ACTIVE_KEYS];
}

export function setActiveKeys(keys?: string[]): Promise<object> {
  return csmInstance.set({ [ACTIVE_KEYS]: keys });
}

export async function getConfigItems(): Promise<ConfigItem[]> {
  const result = await csmInstance.get({ [TAB_LIST]: defaultConfigItems() });
  return result[TAB_LIST];
}

/**
 * 在存储中的最新分组列表上做修改。面板显示的列表可能已经过期（AI 刚新建了分组），
 * 拿它整体写回会把别人刚加的分组删掉，所以每次都基于最新列表按 id 修改。
 */
export function updateConfigItems(
  update: (items: ConfigItem[]) => ConfigItem[]
): Promise<ConfigItem[]> {
  return withStorageLock(async () => {
    const next = update(await getConfigItems());
    await setConfigItems(next);
    return next;
  });
}

export function setConfigItems(items: ConfigItem[]): Promise<object> {
  return csmInstance.set({
    [TAB_LIST]: items.slice(),
    [ACTIVE_KEYS]: items.filter((item) => item.active).map((item) => item.id),
  });
}

export async function getEditingConfigKey(): Promise<string> {
  const result = await csmInstance.get({ [EDITING_CONFIG_KEY]: "0" });
  return result[EDITING_CONFIG_KEY];
}

export function setEditingConfigKey(key: string): Promise<object> {
  return csmInstance.set({ [EDITING_CONFIG_KEY]: key });
}

export function saveConfig(
  jsonc: string,
  editingConfigKey: string
): Promise<object> {
  return withStorageLock(() => writeConfig(jsonc, editingConfigKey));
}

export type EditorSaveResult =
  | { status: "saved"; text: string }
  | { status: "merged"; text: string }
  | { status: "conflict"; theirs: string | undefined };

function sameStoredText(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.replace(/\r\n?/g, "\n") === b.replace(/\r\n?/g, "\n");
}

/**
 * 保存编辑器里的分组内容。base 是编辑器内容所依据的那一版存储内容：
 * 存储里的内容已经不是 base（AI 或另一个标签页改过）时，不直接覆盖，
 * 而是把双方的改动按行合并；双方改了同一处时不写入，交给用户选择。
 */
export function saveEditorText(
  jsonc: string,
  editingConfigKey: string,
  base: string | undefined
): Promise<EditorSaveResult> {
  return withStorageLock(async () => {
    const current = (await getConfig(editingConfigKey))[JSONC_CONFIG];
    if (sameStoredText(current, base)) {
      await writeConfig(jsonc, editingConfigKey);
      return { status: "saved", text: jsonc };
    }
    if (current !== undefined && sameStoredText(current, jsonc)) {
      return { status: "saved", text: current };
    }
    const merged =
      base !== undefined && current !== undefined
        ? mergeText(base, jsonc, current)
        : null;
    if (merged === null) return { status: "conflict", theirs: current };
    await writeConfig(merged, editingConfigKey);
    return { status: "merged", text: merged };
  });
}

/**
 * 面板和别处改了同一处、用户还没选择保留哪一份时，用户的内容先存成草稿，
 * 换分组或关掉面板也不会丢。theirs 是发现冲突时存储里的内容，「保留我的」以它为依据合并。
 */
export interface ConflictDraft {
  text: string;
  theirs?: string;
}
type ConflictDrafts = Record<string, ConflictDraft>;
const CONFLICT_DRAFTS = "editor_conflict_drafts";
let draftQueue: Promise<unknown> = Promise.resolve();

export async function getConflictDrafts(): Promise<ConflictDrafts> {
  const result = await csmInstance.get<{ [CONFLICT_DRAFTS]: ConflictDrafts }>({
    [CONFLICT_DRAFTS]: {},
  });
  const drafts = result[CONFLICT_DRAFTS];
  return drafts && typeof drafts === "object" && !Array.isArray(drafts) ? drafts : {};
}

/** 写入或清除（draft 为 null）一个分组的草稿；同一页面内按调用顺序执行 */
export function setConflictDraft(
  key: string,
  draft: ConflictDraft | null
): Promise<void> {
  const run = async () => {
    const drafts = await getConflictDrafts();
    if (draft) drafts[key] = draft;
    else if (key in drafts) delete drafts[key];
    else return;
    await csmInstance.set({ [CONFLICT_DRAFTS]: drafts });
  };
  const result = draftQueue.then(run, run);
  draftQueue = result.catch(() => undefined);
  return result;
}

async function writeConfig(
  jsonc: string,
  editingConfigKey: string
): Promise<object> {
  const json = JSONC2JSON(jsonc);
  const result = await csmInstance.get<{
    [JSONC_CONFIG]: MaybeLegacy<JsoncByGroup>;
    [JSON_CONFIG]: MaybeLegacy<JsonByGroup>;
  }>({ [JSONC_CONFIG]: {}, [JSON_CONFIG]: {} });

  // 旧格式（整份字符串）直接丢弃，改存为按分组的结构
  const next = {
    [JSONC_CONFIG]: asGroupMap(result[JSONC_CONFIG]),
    [JSON_CONFIG]:
      typeof result[JSONC_CONFIG] === "string"
        ? {}
        : asGroupMap(result[JSON_CONFIG]),
  };
  next[JSONC_CONFIG][editingConfigKey] = jsonc;
  next[JSON_CONFIG][editingConfigKey] = "";
  JSON_Parse(json, (error, parsedJSON) => {
    if (!error) {
      next[JSON_CONFIG][editingConfigKey] = parsedJSON as object;
    }
  });

  return csmInstance.set(next);
}

export async function getChecked(): Promise<string | undefined> {
  const result = await csmInstance.get(DISABLED);
  return result[DISABLED] as string | undefined;
}

export function setChecked(checked?: boolean): Promise<object> {
  return csmInstance.set({ [DISABLED]: checked ? Enabled.YES : Enabled.NO });
}

export async function getOptions(): Promise<OptionsStorage> {
  const result = await csmInstance.get<OptionsStorage>({
    [CLEAR_CACHE_ENABLED]: Enabled.YES,
    [CORS_ENABLED_STORAGE_KEY]: Enabled.YES,
    [MCP_ENABLED_STORAGE_KEY]: Enabled.YES,
  });
  return {
    [CLEAR_CACHE_ENABLED]: result[CLEAR_CACHE_ENABLED],
    [CORS_ENABLED_STORAGE_KEY]: result[CORS_ENABLED_STORAGE_KEY],
    [MCP_ENABLED_STORAGE_KEY]: result[MCP_ENABLED_STORAGE_KEY],
  };
}

/** 只写入传了的选项，没传的保持存储中的现值 */
export function setOptions(
  options: OptionsInput
): Promise<Partial<OptionsStorage>> {
  const next: Partial<OptionsStorage> = {};
  const assign = (key: keyof OptionsStorage, value: boolean | undefined) => {
    if (value !== undefined) next[key] = value ? Enabled.YES : Enabled.NO;
  };
  assign(CLEAR_CACHE_ENABLED, options.clearCacheEnabled);
  assign(CORS_ENABLED_STORAGE_KEY, options.corsEnabled);
  assign(MCP_ENABLED_STORAGE_KEY, options.mcpEnabled);
  return csmInstance.set(next);
}

export function openLink(url: string, isInner: boolean = false): void {
  chrome.tabs.create({
    url: isInner ? chrome.runtime.getURL(url) : url,
  });
}

export async function getThemeMode(): Promise<ThemeMode> {
  const result = await csmInstance.get({
    [THEME_MODE_STORAGE_KEY]: ThemeMode.AUTO,
  });
  return result[THEME_MODE_STORAGE_KEY];
}

export function setThemeMode(mode: ThemeMode): Promise<object> {
  return csmInstance.set({ [THEME_MODE_STORAGE_KEY]: mode });
}

/**
 * 规则导入/导出数据格式（带版本号，便于日后兼容演进）。
 * items 对应 TAB_LIST 的规则分组，rules 是按分组 id 存放的 JSONC 文本。
 */
export interface RuleExport {
  type: "xswitch-rules";
  version: number;
  exportedAt: string;
  items: ConfigItem[];
  rules: Record<string, string>;
}

const RULE_EXPORT_TYPE = "xswitch-rules";
const GROUP_ID_REG = /^[A-Za-z0-9_-]{1,64}$/;
const RULE_EXPORT_VERSION = 1;

/**
 * 把 JSONC 文本安全解析成 JSON 对象；解析失败返回空字符串，
 * 与 saveConfig 里对非法配置的处理保持一致。
 */
function safeParseJsonc(jsonc: string): object | string {
  let parsed: object | string = "";
  JSON_Parse(JSONC2JSON(jsonc || ""), (error, json) => {
    if (!error && json) {
      parsed = json;
    }
  });
  return parsed;
}

/**
 * 校验传入对象是否为合法的 XSwitch 规则导出文件。
 */
export function isValidRuleExport(data: any): data is RuleExport {
  if (
    !data ||
    data.type !== RULE_EXPORT_TYPE ||
    !Array.isArray(data.items) ||
    typeof data.rules !== "object" ||
    data.rules === null ||
    Array.isArray(data.rules)
  ) {
    return false;
  }
  const ids = new Set<string>();
  return data.items.every((it: any) => {
    // id 会用作存储里的键，还要在分组之间唯一；规则内容必须是文本，否则编辑器打不开
    const ok =
      it &&
      typeof it.id === "string" &&
      GROUP_ID_REG.test(it.id) &&
      !ids.has(it.id) &&
      typeof it.name === "string" &&
      ["string", "undefined"].includes(typeof data.rules[it.id]);
    ids.add(it?.id);
    return ok;
  });
}

/**
 * 汇总当前全部规则分组为可分享的导出对象。
 */
export async function exportRules(): Promise<RuleExport> {
  const result = await csmInstance.get<{
    [TAB_LIST]: ConfigItem[];
    [JSONC_CONFIG]: MaybeLegacy<JsoncByGroup>;
  }>({ [TAB_LIST]: defaultConfigItems(), [JSONC_CONFIG]: {} });
  const items = (result[TAB_LIST] || []).map((it) => ({
    id: it.id,
    name: it.name,
    active: !!it.active,
  }));
  const rawJsonc = asGroupMap(result[JSONC_CONFIG]);
  const rules: Record<string, string> = {};
  items.forEach((it) => {
    rules[it.id] = rawJsonc[it.id] || "";
  });
  return {
    type: RULE_EXPORT_TYPE,
    version: RULE_EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    items,
    rules,
  };
}

/** 导入规则（自动加锁）；参数见 writeImportedRules */
export function importRules(
  payload: RuleExport,
  mode: "merge" | "overwrite"
): Promise<void> {
  return withStorageLock(() => writeImportedRules(payload, mode));
}

/**
 * 导入规则，调用方须已持有 withStorageLock。
 * - overwrite：用导入内容替换全部分组（并保证存在默认分组 "0"）。
 * - merge：把导入分组以全新 id 追加到现有分组之后（默认不激活，避免意外改变生效规则）。
 * JSON_CONFIG 均由 JSONC 重新解析生成，保证与编辑器文本一致。
 */
export async function writeImportedRules(
  payload: RuleExport,
  mode: "merge" | "overwrite"
): Promise<void> {
  const result = await csmInstance.get<{
    [TAB_LIST]: ConfigItem[];
    [JSONC_CONFIG]: MaybeLegacy<JsoncByGroup>;
    [JSON_CONFIG]: MaybeLegacy<JsonByGroup>;
  }>({
    [TAB_LIST]: defaultConfigItems(),
    [JSONC_CONFIG]: {},
    [JSON_CONFIG]: {},
  });
  const curItems = result[TAB_LIST] || [];
  const curJsonc = asGroupMap(result[JSONC_CONFIG]);
  const curJson = asGroupMap(result[JSON_CONFIG]);

  let items: ConfigItem[];
  const jsonc: JsoncByGroup = {};
  const json: JsonByGroup = {};

  if (mode === "overwrite") {
    items = payload.items.map((it) => ({
      id: it.id,
      name: it.name,
      active: !!it.active,
    }));
    items.forEach((it) => {
      const content = payload.rules[it.id] || "";
      jsonc[it.id] = content;
      json[it.id] = safeParseJsonc(content);
    });
    // 应用假定始终存在 id 为 "0" 的默认分组，缺失时补上。
    if (!items.some((it) => it.id === "0")) {
      items.unshift({ id: "0", name: "Current", active: true });
      jsonc["0"] = DEFAULT_DATA;
      json["0"] = safeParseJsonc(DEFAULT_DATA);
    }
  } else {
    items = curItems.slice();
    Object.assign(jsonc, curJsonc);
    Object.assign(json, curJson);
    const base = Date.now();
    payload.items.forEach((it, idx) => {
      const newId = String(base + idx);
      items.push({ id: newId, name: it.name, active: false });
      const content = payload.rules[it.id] || "";
      jsonc[newId] = content;
      json[newId] = safeParseJsonc(content);
    });
  }

  await csmInstance.set({
    [TAB_LIST]: items,
    [ACTIVE_KEYS]: items.filter((it) => it.active).map((it) => it.id),
    [JSONC_CONFIG]: jsonc,
    [JSON_CONFIG]: json,
  });
}

/** 清掉已删除分组残留的规则文本和解析结果 */
export function removeUnusedItems(): Promise<void> {
  return withStorageLock(writeWithoutUnusedItems);
}

async function writeWithoutUnusedItems(): Promise<void> {
  const result = await csmInstance.get<{
    [JSONC_CONFIG]: MaybeLegacy<JsoncByGroup>;
    [JSON_CONFIG]: MaybeLegacy<JsonByGroup>;
    [TAB_LIST]: ConfigItem[];
  }>({
    [JSONC_CONFIG]: {},
    [JSON_CONFIG]: {},
    [TAB_LIST]: defaultConfigItems(),
  });
  const jsonc = asGroupMap(result[JSONC_CONFIG]);
  const json = asGroupMap(result[JSON_CONFIG]);
  const stash: { [JSONC_CONFIG]: JsoncByGroup; [JSON_CONFIG]: JsonByGroup } = {
    [JSONC_CONFIG]: {},
    [JSON_CONFIG]: {},
  };
  result[TAB_LIST].forEach((tab) => {
    stash[JSONC_CONFIG][tab.id] = jsonc[tab.id];
    stash[JSON_CONFIG][tab.id] = json[tab.id];
  });
  await csmInstance.set(stash);
}
