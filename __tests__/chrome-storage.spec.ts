import { beforeEach, describe, expect, it } from "vitest";

// 内存版 chrome.storage 桩：get 支持缺省值语义，failNext 可模拟一次 lastError。
const runtime: { lastError?: { message: string } } = {};
let failNext = false;

function makeArea() {
  const data: Record<string, any> = {};
  const settle = (cb: () => void) => {
    if (failNext) {
      failNext = false;
      runtime.lastError = { message: "quota exceeded" };
      cb();
      delete runtime.lastError;
      return;
    }
    cb();
  };
  return {
    _data: data,
    clear() {
      Object.keys(data).forEach((k) => delete data[k]);
    },
    get(keyOrObj: any, cb: (r: any) => void) {
      const result: any = {};
      if (typeof keyOrObj === "string") {
        if (keyOrObj in data) result[keyOrObj] = data[keyOrObj];
      } else {
        Object.keys(keyOrObj).forEach((k) => {
          result[k] = structuredClone(k in data ? data[k] : keyOrObj[k]);
        });
      }
      settle(() => cb(result));
    },
    set(obj: any, cb?: () => void) {
      settle(() => {
        if (!runtime.lastError) Object.assign(data, structuredClone(obj));
        if (cb) cb();
      });
    },
  };
}

const localArea = makeArea();
const syncArea = makeArea();

(globalThis as any).chrome = {
  storage: { local: localArea, sync: syncArea },
  runtime,
};

const {
  getChecked,
  getConfig,
  getConfigItems,
  removeUnusedItems,
  saveConfig,
  setConfigItems,
} = await import("../src/chrome-storage");

beforeEach(() => {
  localArea.clear();
  failNext = false;
});

describe("saveConfig / getConfig", () => {
  it("按分组保存 JSONC 原文和解析结果", async () => {
    await saveConfig('{ // 注释\n "proxy": [] }', "0");
    expect(await getConfig("0")).toEqual({
      config_for_shown: '{ // 注释\n "proxy": [] }',
    });
    expect(localArea._data.config).toEqual({ 0: { proxy: [] } });
  });

  it("JSONC 解析失败时 JSON 存空字符串", async () => {
    await saveConfig("{ broken", "0");
    expect(localArea._data.config).toEqual({ 0: "" });
  });

  it("把旧版整串格式迁移成按分组的结构", async () => {
    localArea._data.config_for_shown = '{"proxy":[]}';
    localArea._data.config = { proxy: [] };
    expect(await getConfig("0")).toEqual({ config_for_shown: '{"proxy":[]}' });

    await saveConfig('{"cors":[]}', "1");
    expect(localArea._data.config_for_shown).toEqual({ 1: '{"cors":[]}' });
    expect(localArea._data.config).toEqual({ 1: { cors: [] } });
  });
});

describe("分组", () => {
  it("没有存过分组时返回默认分组", async () => {
    expect(await getConfigItems()).toEqual([
      { id: "0", name: "Current", active: true },
    ]);
  });

  it("保存分组时同步写入已启用的 id", async () => {
    await setConfigItems([
      { id: "0", name: "Current", active: true },
      { id: "1", name: "B", active: false },
      { id: "2", name: "C", active: true },
    ]);
    expect(localArea._data.active_keys).toEqual(["0", "2"]);
  });

  it("removeUnusedItems 清掉已删除分组的规则", async () => {
    await saveConfig("{}", "0");
    await saveConfig("{}", "9");
    await setConfigItems([{ id: "0", name: "Current", active: true }]);
    await removeUnusedItems();
    expect(Object.keys(localArea._data.config_for_shown)).toEqual(["0"]);
    expect(Object.keys(localArea._data.config)).toEqual(["0"]);
  });
});

describe("错误处理", () => {
  it("开关从未设置过时返回 undefined", async () => {
    expect(await getChecked()).toBeUndefined();
  });

  it("storage 报错时 Promise 被拒绝，而不是一直挂起", async () => {
    failNext = true;
    await expect(getConfigItems()).rejects.toEqual({
      message: "quota exceeded",
    });
    failNext = true;
    await expect(saveConfig("{}", "0")).rejects.toEqual({
      message: "quota exceeded",
    });
  });
});
