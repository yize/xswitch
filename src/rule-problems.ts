/**
 * 把后台的规则生效结果翻译成弹窗里给用户看的提示文案。
 */
import type { ConfigItem } from "./chrome-storage";
import type { RuleApplyResult, SkippedRule } from "./rule-status";

const RULE_KIND_LABEL: Record<SkippedRule["kind"], string> = {
  proxy: "转发规则",
  cors: "CORS 规则",
  dev: "dev 映射",
  headers: "请求头规则",
  pages: "pages",
  config: "规则文本",
};

export function describeRuleProblems(
  status: RuleApplyResult | null,
  items: ConfigItem[]
): string[] {
  if (!status) return [];
  if (!status.ok) {
    return [`全部规则未能生效：${status.error || "未知错误"}`];
  }
  return status.skipped.map((problem) => {
    const group = items.find((item) => item.id === problem.group);
    const where = group ? `「${group.name}」` : "";
    const label = RULE_KIND_LABEL[problem.kind] || problem.kind;
    const position = problem.kind === "pages" || problem.kind === "config" ? "" : `第 ${problem.index + 1} 条`;
    const pattern = problem.pattern ? `（${problem.pattern}）` : "";
    return `${where}${position}${label}${pattern}：${problem.reason}`;
  });
}
