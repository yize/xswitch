import { beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "jsonc-parser";

interface RuleSnapshot {
  type: "xswitch-rules";
  version: number;
  exportedAt: string;
  items: Array<{ id: string; name: string; active: boolean }>;
  rules: Record<string, string>;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

async function createBridge() {
  let rules: RuleSnapshot = {
    type: "xswitch-rules",
    version: 1,
    exportedAt: "2026-07-20T00:00:00.000Z",
    items: [{ id: "0", name: "Current", active: true }],
    rules: { "0": '{"proxy":[],"cors":[]}' },
  };
  const originalRules = clone(rules);
  let extensionEnabled = true;
  let options = {
    clearCacheEnabled: "enabled",
    corsEnabled: "enabled",
    mcpEnabled: "enabled",
  };
  let backups: unknown[] = [];
  let corruptNextImport = false;

  const exportRules = vi.fn(async () => clone(rules));
  const importRules = vi.fn(async (snapshot: RuleSnapshot) => {
    rules = clone(snapshot);
    if (corruptNextImport) {
      corruptNextImport = false;
      rules.items = rules.items.filter((item) => item.id !== "0");
      delete rules.rules["0"];
    }
  });
  const getChecked = vi.fn(async () =>
    extensionEnabled ? "enabled" : "disabled"
  );
  const setChecked = vi.fn(async (enabled: boolean) => {
    extensionEnabled = enabled;
    return {};
  });
  const getOptions = vi.fn(async () => ({ ...options }));
  const setOptions = vi.fn(async (next: Record<string, boolean>) => {
    options = {
      clearCacheEnabled: next.clearCacheEnabled ? "enabled" : "disabled",
      corsEnabled: next.corsEnabled ? "enabled" : "disabled",
      mcpEnabled: next.mcpEnabled ? "enabled" : "disabled",
    };
    return options;
  });

  vi.doMock("../src/chrome-storage", () => ({
    exportRules,
    importRules,
    writeImportedRules: importRules,
    withStorageLock: (task: () => Promise<unknown>) => task(),
    getChecked,
    setChecked,
    getOptions,
    setOptions,
  }));

  let messageListener: ((message: unknown) => void) | undefined;
  const postedMessages: Array<Record<string, unknown>> = [];
  const port = {
    onMessage: {
      addListener(listener: (message: unknown) => void) {
        messageListener = listener;
      },
    },
    onDisconnect: { addListener: vi.fn() },
    postMessage(message: Record<string, unknown>) {
      postedMessages.push(message);
    },
    disconnect: vi.fn(),
  };

  vi.stubGlobal("chrome", {
    permissions: {
      contains: (_permissions: unknown, callback: (granted: boolean) => void) =>
        callback(true),
    },
    runtime: {
      lastError: undefined,
      connectNative: () => port,
      getManifest: () => ({ version: "test" }),
    },
    storage: {
      local: {
        get(defaults: Record<string, unknown>, callback: (value: unknown) => void) {
          callback({
            mcpBackups:
              backups.length > 0 ? clone(backups) : clone(defaults.mcpBackups),
          });
        },
        set(value: { mcpBackups: unknown[] }, callback: () => void) {
          backups = clone(value.mcpBackups);
          callback();
        },
      },
    },
  });

  const { setMcpBridgeEnabled } = await import("../src/mcp-bridge");
  setMcpBridgeEnabled(true);
  await vi.waitFor(() => expect(messageListener).toBeTypeOf("function"));

  async function send(method: string, params: Record<string, unknown> = {}) {
    const id = crypto.randomUUID();
    messageListener?.({ type: "request", id, method, params });
    await vi.waitFor(() =>
      expect(postedMessages.some((message) => message.id === id)).toBe(true)
    );
    return postedMessages.find((message) => message.id === id);
  }

  return {
    send,
    originalRules,
    getRules: () => clone(rules),
    getBackups: () => clone(backups) as Array<Record<string, unknown>>,
    corruptNextWrite: () => {
      corruptNextImport = true;
    },
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("MCP bridge rollback safety", () => {
  it("stores a committed snapshot before a successful write", async () => {
    const bridge = await createBridge();
    const response = await bridge.send("upsert_rule_group", {
      name: "AI Test",
      active: false,
      proxy: [["https://example.invalid/a.js", "http://127.0.0.1:3000/a.js"]],
      cors: [],
    });

    expect(response?.error).toBeUndefined();
    expect(response?.result).toMatchObject({ rollback_available: true });
    const savedRules = bridge.getRules();
    expect(savedRules.items).toHaveLength(2);
    const createdId = savedRules.items.find((item) => item.id !== "0")?.id;
    const createdJsonc = createdId ? savedRules.rules[createdId] : "";
    expect(createdJsonc).toContain(
      "// Use IntelliSense to learn about possible links."
    );
    expect(createdJsonc).toContain("// `Command/Ctrl + click` to visit:");
    expect(createdJsonc).toContain("// urls that want CORS");
    expect(parse(createdJsonc, [], { allowTrailingComma: true })).toMatchObject({
      proxy: [
        ["https://example.invalid/a.js", "http://127.0.0.1:3000/a.js"],
      ],
    });
    expect(bridge.getBackups()).toHaveLength(1);
    expect(bridge.getBackups()[0]).toMatchObject({
      operation: "upsert_rule_group",
      status: "committed",
      state: { rules: bridge.originalRules },
    });
  });

  it("preserves JSONC comments when updating an existing rule group", async () => {
    const bridge = await createBridge();
    await bridge.send("upsert_rule_group", {
      name: "Commented",
      active: false,
      proxy: [["https://example.invalid/old.js", "http://127.0.0.1/old.js"]],
      cors: [],
    });
    const created = bridge.getRules().items.find((item) => item.id !== "0");
    if (!created) throw new Error("Expected a created rule group");

    await bridge.send("upsert_rule_group", {
      group_id: created.id,
      proxy: [["https://example.invalid/new.js", "http://127.0.0.1/new.js"]],
    });

    const updatedJsonc = bridge.getRules().rules[created.id];
    expect(updatedJsonc).toContain(
      "// Use IntelliSense to learn about possible links."
    );
    expect(updatedJsonc).toContain("// `Command/Ctrl + click` to visit:");
    expect(updatedJsonc).toContain("// urls that want CORS");
    expect(parse(updatedJsonc, [], { allowTrailingComma: true })).toMatchObject({
      proxy: [
        ["https://example.invalid/new.js", "http://127.0.0.1/new.js"],
      ],
    });
  });

  it("automatically restores the snapshot when post-write validation fails", async () => {
    const bridge = await createBridge();
    bridge.corruptNextWrite();
    const response = await bridge.send("upsert_rule_group", {
      name: "Broken Test",
      active: false,
      proxy: [],
      cors: [],
    });

    expect(response?.error).toContain("已自动回滚");
    expect(bridge.getRules()).toEqual(bridge.originalRules);
    expect(bridge.getBackups()).toEqual([]);
  });

  it("backs up the current state before restoring an earlier snapshot", async () => {
    const bridge = await createBridge();
    await bridge.send("upsert_rule_group", {
      name: "Undo Me",
      active: false,
      proxy: [],
      cors: [],
    });
    const changedRules = bridge.getRules();
    const originalBackupId = bridge.getBackups()[0].id;

    const response = await bridge.send("restore_backup");

    expect(response?.result).toMatchObject({
      restored_backup_id: originalBackupId,
      rollback_available: true,
    });
    expect(bridge.getRules()).toEqual(bridge.originalRules);
    expect(bridge.getBackups()).toHaveLength(2);
    expect(bridge.getBackups()[0]).toMatchObject({
      operation: "restore_backup",
      status: "committed",
      state: { rules: changedRules },
    });
  });
});

describe("MCP dev-server mapping", () => {
  it("creates one group per page origin and updates it on repeat calls", async () => {
    const bridge = await createBridge();
    const first = await bridge.send("map_dev_server", {
      page: "https://app.example.com/dashboard",
      server: "http://localhost:5173",
    });

    expect(first?.error).toBeUndefined();
    expect(first?.result).toMatchObject({
      group: { name: "Dev: https://app.example.com", active: true },
      mapping: {
        page: "https://app.example.com",
        server: "http://localhost:5173/",
        enabled: true,
      },
      rollback_available: true,
    });
    const created = bridge.getRules().items.find((item) => item.id !== "0");
    if (!created) throw new Error("Expected a dev mapping group");
    expect(
      parse(bridge.getRules().rules[created.id], [], { allowTrailingComma: true })
    ).toMatchObject({
      proxy: [],
      dev: [{ page: "https://app.example.com", server: "http://localhost:5173/" }],
    });

    await bridge.send("map_dev_server", {
      page: "https://app.example.com",
      server: "http://localhost:4000/base",
      entry: "/static/index-.*\\.js",
      enabled: false,
    });

    const rules = bridge.getRules();
    expect(rules.items).toHaveLength(2);
    expect(rules.items.find((item) => item.id === created.id)?.active).toBe(false);
    expect(
      parse(rules.rules[created.id], [], { allowTrailingComma: true }).dev
    ).toEqual([
      {
        page: "https://app.example.com",
        server: "http://localhost:4000/base/",
        entry: "/static/index-.*\\.js",
      },
    ]);
  });

  it("rejects an invalid mapping without touching stored rules", async () => {
    const bridge = await createBridge();
    const response = await bridge.send("map_dev_server", {
      page: "https://app.example.com",
      server: "localhost:5173",
    });

    expect(response?.error).toContain("dev.server");
    expect(bridge.getRules()).toEqual(bridge.originalRules);
  });

  it("exposes dev mappings through get_state and upsert_rule_group", async () => {
    const bridge = await createBridge();
    await bridge.send("upsert_rule_group", {
      group_id: "0",
      dev: [{ page: "https://a.example", server: "http://127.0.0.1:3000/" }],
    });

    const state = await bridge.send("get_state");
    expect(state?.result).toMatchObject({
      groups: [
        {
          id: "0",
          config: {
            dev: [{ page: "https://a.example", server: "http://127.0.0.1:3000/" }],
          },
        },
      ],
    });
  });
});

describe("MCP rule status", () => {
  it("reports whether the browser accepted the rules and which were skipped", async () => {
    const bridge = await createBridge();
    const { registerRuleApplier } = await import("../src/rule-status");
    registerRuleApplier(async () => ({
      ok: true,
      ruleCount: 1,
      skipped: [
        { kind: "proxy", index: 1, pattern: "a(?!b)", reason: "unsupported" },
      ],
    }));

    const response = await bridge.send("upsert_rule_group", {
      name: "Diagnosed",
      active: true,
      proxy: [
        ["https://example.invalid/a.js", "http://127.0.0.1:3000/a.js"],
        ["a(?!b)", "c"],
      ],
    });

    expect(response?.result).toMatchObject({
      rule_status: {
        applied: true,
        active_browser_rules: 1,
        skipped_rules: [{ kind: "proxy", index: 1, pattern: "a(?!b)" }],
      },
    });
  });

  it("rolls the write back when the browser rejects the whole rule set", async () => {
    const bridge = await createBridge();
    const { registerRuleApplier } = await import("../src/rule-status");
    let calls = 0;
    registerRuleApplier(async () => {
      calls += 1;
      return { ok: false, ruleCount: 0, skipped: [], error: "quota exceeded" };
    });

    const response = await bridge.send("upsert_rule_group", {
      name: "Rejected",
      active: true,
      proxy: [["https://example.invalid/a.js", "http://127.0.0.1:3000/a.js"]],
    });

    expect(calls).toBe(1);
    expect(response?.error).toContain("规则未能生效: quota exceeded");
    expect(response?.error).toContain("已自动回滚");
    expect(bridge.getRules()).toEqual(bridge.originalRules);
  });

  it("returns applied: null when the rule engine is not available", async () => {
    const bridge = await createBridge();
    const response = await bridge.send("set_extension_enabled", { enabled: false });
    expect(response?.result).toMatchObject({ rule_status: { applied: null } });
  });
});

describe("MCP headers and page scoping", () => {
  it("stores header rules and page scope, and preserves them on partial updates", async () => {
    const bridge = await createBridge();
    const created = await bridge.send("upsert_rule_group", {
      name: "Local API",
      active: true,
      proxy: [["https://api.example.com/", "http://127.0.0.1:4000/"]],
      headers: [
        { match: "127.0.0.1:4000", request: { Authorization: "Bearer abc" } },
      ],
      pages: ["app.example.com"],
    });
    expect(created?.error).toBeUndefined();
    const group = bridge.getRules().items.find((item) => item.id !== "0");
    if (!group) throw new Error("Expected a created rule group");

    await bridge.send("upsert_rule_group", { group_id: group.id, cors: ["127.0.0.1:4000"] });

    expect(
      parse(bridge.getRules().rules[group.id], [], { allowTrailingComma: true })
    ).toMatchObject({
      proxy: [["https://api.example.com/", "http://127.0.0.1:4000/"]],
      cors: ["127.0.0.1:4000"],
      headers: [
        { match: "127.0.0.1:4000", request: { Authorization: "Bearer abc" } },
      ],
      pages: ["app.example.com"],
    });
    const state = await bridge.send("get_state");
    expect(
      (state?.result as any).groups.find((item: any) => item.id === group.id).config
    ).toMatchObject({ pages: ["app.example.com"], headers: [{ match: "127.0.0.1:4000" }] });
  });

  it("rejects invalid headers and pages without writing", async () => {
    const bridge = await createBridge();
    const badHeaders = await bridge.send("upsert_rule_group", {
      group_id: "0",
      headers: [{ match: "a.com" }],
    });
    expect(badHeaders?.error).toContain("至少");
    const badPages = await bridge.send("upsert_rule_group", {
      group_id: "0",
      pages: ["not a domain"],
    });
    expect(badPages?.error).toContain("pages");
    expect(bridge.getRules()).toEqual(bridge.originalRules);
  });
});

