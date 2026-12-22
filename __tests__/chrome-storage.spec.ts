import { beforeEach, describe, expect, it, vi } from "vitest";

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
  setOptions,
  updateConfigItems,
  importRules,
  saveEditorText,
  getConflictDrafts,
  setConflictDraft,
} = await import("../src/chrome-storage");
const { JSONC_CONFIG, JSON_CONFIG } = await import("../src/constants");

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

describe("选项", () => {
  it("只写入传了的选项，不影响其余选项", async () => {
    localArea._data.corsEnabled = "disabled";
    localArea._data.mcpEnabled = "enabled";
    await setOptions({ clearCacheEnabled: false });
    expect(localArea._data).toEqual({
      clearCacheEnabled: "disabled",
      corsEnabled: "disabled",
      mcpEnabled: "enabled",
    });
  });
});

describe("迁移 storage.sync 历史数据", () => {
  const FLAG = "sync_storage_data_has_been_migarated_to_local";

  async function migrate(sync: Record<string, unknown>) {
    syncArea.clear();
    Object.assign(syncArea._data, sync);
    vi.resetModules();
    await import("../src/chrome-storage");
    await vi.waitFor(() =>
      expect(localArea._data[FLAG]).toEqual({ migarated: true })
    );
  }

  it("没有历史数据时只记标记，不覆盖已写入的配置", async () => {
    const mine = { 0: '{"proxy":[["a","b"]]}' };
    localArea._data.config_for_shown = structuredClone(mine);
    await migrate({});
    expect(localArea._data).toEqual({
      [FLAG]: { migarated: true },
      config_for_shown: mine,
    });
  });

  it("按分组迁移，整串的旧格式归到默认分组", async () => {
    await migrate({ config_for_shown: '{"proxy":[]}', config: { 0: { proxy: [] } } });
    expect(localArea._data.config_for_shown).toEqual({ 0: '{"proxy":[]}' });
    expect(localArea._data.config).toEqual({ 0: { proxy: [] } });
  });
});

describe("并发写入", () => {
  it("修改分组列表时基于最新列表，不会删掉别处刚建的分组", async () => {
    await setConfigItems([{ id: "0", name: "Current", active: true }]);
    const staleView = await getConfigItems();
    // 面板读到列表之后，AI 新建了一个分组
    await setConfigItems([...staleView, { id: "ai", name: "AI", active: true }]);
    await updateConfigItems((list) =>
      list.map((item) => (item.id === "0" ? { ...item, name: "改名" } : item))
    );
    expect((await getConfigItems()).map((item) => item.name)).toEqual(["改名", "AI"]);
    expect(localArea._data.active_keys).toEqual(["0", "ai"]);
  });

  it("面板保存和整体导入交错发生时，双方的改动都保留", async () => {
    await setConfigItems([{ id: "0", name: "Current", active: true }]);
    await saveConfig("{}", "0");
    const payload = {
      type: "xswitch-rules" as const,
      version: 1,
      exportedAt: "x",
      items: [
        { id: "0", name: "Current", active: true },
        { id: "ai", name: "AI", active: true },
      ],
      rules: { 0: "{}", ai: '{"proxy":[]}' },
    };
    await Promise.all([
      importRules(payload, "overwrite"),
      saveConfig('{"cors":["a.com"]}', "0"),
    ]);
    expect(localArea._data.config_for_shown).toEqual({
      0: '{"cors":["a.com"]}',
      ai: '{"proxy":[]}',
    });
  });
});

describe("saveEditorText", () => {
  beforeEach(() => {
    localArea.clear();
    syncArea.clear();
    failNext = false;
  });

  const base = '{\n  "proxy": [\n    ["a.com", "b.com"]\n  ],\n  // note\n  "cors": []\n}';

  it("存储里还是编辑器依据的那一版时直接保存", async () => {
    await saveConfig(base, "1");
    const mine = base.replace("note", "mine");
    await expect(saveEditorText(mine, "1", base)).resolves.toEqual({
      status: "saved",
      text: mine,
    });
    expect((await getConfig("1"))[JSONC_CONFIG]).toBe(mine);
  });

  it("别处改了别的行时合并双方改动，不覆盖对方", async () => {
    const theirs = base.replace('"b.com"', '"ai.com"');
    await saveConfig(theirs, "1");
    const mine = base.replace("note", "mine");
    const result = await saveEditorText(mine, "1", base);
    expect(result.status).toBe("merged");
    const stored = (await getConfig("1"))[JSONC_CONFIG];
    expect(stored).toContain('"ai.com"');
    expect(stored).toContain("// mine");
    expect(localArea._data[JSON_CONFIG]["1"]).toMatchObject({
      proxy: [["a.com", "ai.com"]],
    });
  });

  it("双方改了同一处时不写入，返回对方的内容", async () => {
    const theirs = base.replace('"b.com"', '"ai.com"');
    await saveConfig(theirs, "1");
    const mine = base.replace('"b.com"', '"mine.com"');
    await expect(saveEditorText(mine, "1", base)).resolves.toEqual({
      status: "conflict",
      theirs,
    });
    expect((await getConfig("1"))[JSONC_CONFIG]).toBe(theirs);
  });

  it("分组还没有内容时可以保存", async () => {
    await expect(saveEditorText("{}", "7", undefined)).resolves.toEqual({
      status: "saved",
      text: "{}",
    });
  });
});

describe("冲突草稿", () => {
  beforeEach(() => {
    localArea.clear();
  });

  it("按分组保存和清除，互不影响", async () => {
    await Promise.all([
      setConflictDraft("1", { text: "mine-1", theirs: "theirs-1" }),
      setConflictDraft("2", { text: "mine-2" }),
    ]);
    expect(await getConflictDrafts()).toEqual({
      "1": { text: "mine-1", theirs: "theirs-1" },
      "2": { text: "mine-2" },
    });
    await setConflictDraft("1", null);
    expect(await getConflictDrafts()).toEqual({ "2": { text: "mine-2" } });
  });

  it("保存「保留我的」时以发现冲突时的对方内容为依据，保留对方之后在别处的改动", async () => {
    const base = '{\n  "proxy": [\n    ["a.com", "b.com"]\n  ],\n  "cors": ["x.com"]\n}';
    const theirsAtConflict = base.replace('"b.com"', '"ai.com"');
    const later = theirsAtConflict.replace('"x.com"', '"z.com"');
    await saveConfig(later, "1");
    const mine = base.replace('"b.com"', '"mine.com"');
    const result = await saveEditorText(mine, "1", theirsAtConflict);
    expect(result.status).toBe("merged");
    const stored = (await getConfig("1"))[JSONC_CONFIG];
    expect(stored).toContain('"mine.com"');
    expect(stored).toContain('"z.com"');
  });
});
