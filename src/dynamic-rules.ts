/**
 * 把 declarative-net-request.ts 生成的规则写入浏览器的动态规则。
 * 规则生成是纯函数，这里负责与 chrome.declarativeNetRequest 打交道：
 * 串行更新、剔除 RE2 不支持的正则、记录生效结果。
 */
import {
  buildEntries,
  type GroupConfig,
  type RuleEntry,
} from "./declarative-net-request";
import {
  recordRuleApplyResult,
  type RuleApplyResult,
  type SkippedRule,
} from "./rule-status";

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
