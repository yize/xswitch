/**
 * MCP 改规则前的本地快照：写入前先备份，失败自动回滚；
 * 扩展在写入中途被关闭时，下次收到请求前先恢复未完成的那次写入。
 */
import { Enabled } from "./enums";
import {
  exportRules,
  getChecked,
  getOptions,
  setChecked,
  setOptions,
  withStorageLock,
  writeImportedRules,
  type RuleExport,
} from "./chrome-storage";
import { MCP_BACKUPS_STORAGE_KEY } from "./constants";

const MAX_MCP_BACKUPS = 10;

export interface McpBackup {
  id: string;
  created_at: string;
  operation: string;
  status: "pending" | "committed" | "recovered";
  state: {
    rules: RuleExport;
    extension_enabled: boolean;
    clear_cache_enabled: boolean;
    cors_enabled: boolean;
  };
}

let recoveryPromise: Promise<void> | null = null;

export function getBackups(): Promise<McpBackup[]> {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(
      { [MCP_BACKUPS_STORAGE_KEY]: [] },
      (result: Record<string, unknown>) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        const value = result[MCP_BACKUPS_STORAGE_KEY];
        resolve(Array.isArray(value) ? (value as McpBackup[]) : []);
      }
    );
  });
}

function setBackups(backups: McpBackup[]): Promise<void> {
  return new Promise((resolve, reject) => {
    chrome.storage.local.set(
      { [MCP_BACKUPS_STORAGE_KEY]: backups.slice(0, MAX_MCP_BACKUPS) },
      () => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve();
      }
    );
  });
}

export async function captureBackup(operation: string): Promise<McpBackup> {
  const [rules, enabled, options] = await Promise.all([
    exportRules(),
    getChecked(),
    getOptions(),
  ]);
  const backup: McpBackup = {
    id: crypto.randomUUID(),
    created_at: new Date().toISOString(),
    operation,
    status: "pending",
    state: {
      rules,
      extension_enabled: enabled !== Enabled.NO,
      clear_cache_enabled: options.clearCacheEnabled !== Enabled.NO,
      cors_enabled: options.corsEnabled !== Enabled.NO,
    },
  };
  const backups = await getBackups();
  await setBackups([backup, ...backups]);
  return backup;
}

export async function updateBackupStatus(
  id: string,
  status: McpBackup["status"]
): Promise<void> {
  const backups = await getBackups();
  await setBackups(
    backups.map((backup) => (backup.id === id ? { ...backup, status } : backup))
  );
}

export async function removeBackup(id: string): Promise<void> {
  await setBackups((await getBackups()).filter((backup) => backup.id !== id));
}

/** 调用方须已持有 withStorageLock */
export async function restoreBackupState(backup: McpBackup): Promise<void> {
  const options = await getOptions();
  await writeImportedRules(backup.state.rules, "overwrite");
  await setChecked(backup.state.extension_enabled);
  await setOptions({
    clearCacheEnabled: backup.state.clear_cache_enabled,
    corsEnabled: backup.state.cors_enabled,
    mcpEnabled: options.mcpEnabled !== Enabled.NO,
  });
}

export async function validateStoredRules(): Promise<void> {
  const snapshot = await exportRules();
  const ids = snapshot.items.map((item) => item.id);
  if (!ids.includes("0")) throw new Error("写入后默认规则分组丢失");
  if (new Set(ids).size !== ids.length) {
    throw new Error("写入后规则分组 ID 重复");
  }
  for (const id of ids) {
    if (typeof snapshot.rules[id] !== "string") {
      throw new Error(`写入后规则分组缺少配置: ${id}`);
    }
  }
}

async function recoverPendingBackup(): Promise<void> {
  const pending = (await getBackups()).find(
    (backup) => backup.status === "pending"
  );
  if (!pending) return;
  await restoreBackupState(pending);
  await updateBackupStatus(pending.id, "recovered");
}

export function ensureBackupRecovery(): Promise<void> {
  if (!recoveryPromise) {
    recoveryPromise = withStorageLock(recoverPendingBackup).catch((error) => {
      recoveryPromise = null;
      throw error;
    });
  }
  return recoveryPromise;
}

/** 自动回滚失败、留下未完成的备份时调用，让下一次请求重新尝试恢复 */
export function resetBackupRecovery(): void {
  recoveryPromise = null;
}
