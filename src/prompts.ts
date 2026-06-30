export type CursorAgentMode = "ask" | "plan" | "default";

export function buildReviewPrompt(workspace: string, base: string, extra: string): string {
  const diffHint = base.trim()
    ? `Дополнительно: git diff ${base.trim()}...HEAD и git log --oneline ${base.trim()}..HEAD`
    : "git status; git diff; git diff --cached";

  return [
    "MODE: VP_CODE_REVIEW",
    "",
    `Workspace: ${workspace}`,
    "",
    `1. Собери все текущие правки: ${diffHint}`,
    "2. Для каждого изменённого файла — полный путь от корня репо.",
    "3. MCP local-project (обязательно до выводов):",
    '   - read_context({ module: "review", type: "rules" })',
    "   - list_review_profiles()",
    "   - read_review_profile для всех matched profiles",
    "   - validation/import → techniques-core обязателен",
    "4. grep callers/callees по techniques-core для L2/L3.",
    "5. Отчёт: scope, tier, findings (blocker/major/minor/nit), impact, test plan.",
    "6. Не коммитить и не пушить без явной просьбы.",
    "",
    "CLI-override: delegate MCP отключён. НЕ вызывать delegate_*.",
    "Discussion mode — parallel grep/Read/MCP local-project; spot-check самому.",
    extra.trim(),
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildDebugPrompt(
  workspace: string,
  symptom: string,
  moduleHint: string,
): string {
  return [
    "MODE: VP_DEBUG_HYPOTHESIS",
    "",
    `Workspace: ${workspace}`,
    `Symptom: ${symptom.trim()}`,
    moduleHint.trim(),
    "",
    "Read-only: не править код, не коммитить.",
    "",
    "1. MCP local-project:",
    '   - read_context({ module: "_shared", type: "rules" }) — §0 data-flow',
    "   - list_debug_techniques()",
    "   - read_debug_technique для 0–2 подходящих techniques",
    "2. Data-flow: source → mutations → shape в точке сбоя.",
    "3. read_context side-effects + list_contracts/read_contract для затронутого module.",
    "4. grep/Read для evidence (file:line anchors).",
    "5. Выход: таблица до 5 гипотез (hypothesis | confidence | evidence | next experiment).",
    "",
    "CLI-override: delegate MCP отключён. НЕ вызывать delegate_*.",
  ]
    .filter(Boolean)
    .join("\n");
}
