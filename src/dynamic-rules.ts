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

function skipEntry(entry: RuleEntry, reason: string): SkippedRule {
  return {
    kind: entry.kind,
    index: entry.index,
    pattern: entry.pattern,
    ...(entry.group === undefined ? {} : { group: entry.group }),
    reason,
  };
}

/** 浏览器拒绝某条规则时的报错，都以 "Rule with id N" 指明是哪一条 */
const REJECTED_RULE_REG = /Rule with id (\d+)\b/;

function describeRejection(message: string): string {
  if (/non-ascii/i.test(message)) {
    return "正则里不能直接写中文等非 ASCII 字符，请换成浏览器地址里实际的编码形式（如 %E4%B8%AD，中文域名写 xn-- 开头的形式）";
  }
  if (/header value/i.test(message)) return "请求头或响应头的值不合法（如含有换行）";
  if (/regexSubstitution/.test(message)) return "替换结果不是浏览器能接受的写法";
  return `浏览器拒绝了这条规则：${message}`;
}

/**
 * 写入规则。浏览器对整批规则要么全收要么全拒，所以被点名拒绝的那条要
 * 剔除后重试，避免一条写错让其余规则全部失效。返回实际写入的规则。
 */
async function applyEntries(
  entries: RuleEntry[],
  removeRuleIds: number[],
  skipped: SkippedRule[]
): Promise<RuleEntry[]> {
  let remaining = entries;
  for (;;) {
    if (removeRuleIds.length === 0 && remaining.length === 0) return remaining;
    try {
      // Chrome 会先应用 removeRuleIds 再应用 addRules，单次调用即可避免 id 冲突
      await chrome.declarativeNetRequest.updateDynamicRules({
        removeRuleIds,
        addRules: remaining.map((entry) => entry.rule),
      });
      return remaining;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const rejectedId = Number(REJECTED_RULE_REG.exec(message)?.[1]);
      const rejected = remaining.find((entry) => entry.rule.id === rejectedId);
      if (!rejected) throw error;
      skipped.push(skipEntry(rejected, describeRejection(message)));
      remaining = remaining.filter((entry) => entry !== rejected);
    }
  }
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
      skipped.push(
        skipEntry(
          entry,
          result.reason === "memoryLimitExceeded"
            ? "正则过于复杂，超出浏览器限制"
            : "浏览器不支持该正则写法（如前瞻、反向引用）"
        )
      );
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
      const applied = await applyEntries(entries, removeRuleIds, skipped);
      result = { ok: true, ruleCount: applied.length, skipped };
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
