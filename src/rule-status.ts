/**
 * 规则生效状态的共享出口。
 *
 * background 负责真正应用 declarativeNetRequest 规则；MCP 桥接等模块需要知道
 * "写入存储之后规则到底有没有生效"。为避免两者互相 import 形成环，
 * 由 background 在这里注册应用函数，其他模块通过 requestRuleApply 触发并拿到结果。
 */

export interface SkippedRule {
  /** config 表示整个分组的规则文本解析不了 */
  kind: "proxy" | "cors" | "dev" | "headers" | "pages" | "config";
  /** 所在规则分组的 id */
  group?: string;
  /** 在该分组对应数组里的下标 */
  index: number;
  /** 规则的匹配串（dev 映射、pages、config 没有） */
  pattern?: string;
  reason: string;
}

export interface RuleApplyResult {
  /** 规则是否成功写入浏览器 */
  ok: boolean;
  /** 实际生效的浏览器规则条数 */
  ruleCount: number;
  /** 被跳过的规则及原因；其余规则不受影响 */
  skipped: SkippedRule[];
  /** 整批更新失败时的错误信息 */
  error?: string;
}

type RuleApplier = () => Promise<RuleApplyResult>;

let applier: RuleApplier | null = null;
let lastResult: RuleApplyResult | null = null;

export function registerRuleApplier(fn: RuleApplier): void {
  applier = fn;
}

export function recordRuleApplyResult(result: RuleApplyResult): void {
  lastResult = result;
}

export function getLastRuleApplyResult(): RuleApplyResult | null {
  return lastResult;
}

/**
 * 立即按存储中的最新配置重新应用规则并返回结果。
 * 未注册应用函数（例如单元测试环境）时返回 null。
 */
export async function requestRuleApply(): Promise<RuleApplyResult | null> {
  if (!applier) return null;
  return applier();
}
