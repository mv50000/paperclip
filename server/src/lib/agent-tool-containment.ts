// RK9 Custom (RK9-156): an operator contains an agent with
// adapterConfig.disallowedTools (RK9-83), for example a support agent that
// reads untrusted customer text and has no Bash. Routes use this check to keep
// agent keys from undoing that containment (adapter config, skills).
export function hasAgentToolContainment(adapterConfig: unknown): boolean {
  if (!adapterConfig || typeof adapterConfig !== "object" || Array.isArray(adapterConfig)) return false;
  const disallowed = (adapterConfig as Record<string, unknown>).disallowedTools;
  if (Array.isArray(disallowed)) return disallowed.some((tool) => typeof tool === "string" && tool.trim().length > 0);
  return typeof disallowed === "string" && disallowed.trim().length > 0;
}

// RK9 Custom (RK9-1093): a per-issue adapter override (issue.assigneeAdapterOverrides)
// is spread over the assignee's adapterConfig on every run. Agent keys may only
// pick the model and the reasoning effort there. Any other key (disallowedTools,
// extraArgs, command, env, additionalMcpConfigPaths, ...) could undo a tool
// containment or start a host command, so only a board user may set it.
export const AGENT_ISSUE_ADAPTER_OVERRIDE_KEYS: ReadonlySet<string> = new Set([
  "model",
  "effort",
  "modelReasoningEffort",
  "reasoningEffort",
  "variant",
  "thinking",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Keys of an issue adapter-override `adapterConfig` that an agent key may not set. */
export function collectDisallowedAgentIssueAdapterOverrideKeys(assigneeAdapterOverrides: unknown): string[] {
  if (!isPlainRecord(assigneeAdapterOverrides)) return [];
  const adapterConfig = assigneeAdapterOverrides.adapterConfig;
  if (!isPlainRecord(adapterConfig)) return [];
  return Object.keys(adapterConfig).filter((key) => !AGENT_ISSUE_ADAPTER_OVERRIDE_KEYS.has(key));
}

/**
 * Defense in depth for the heartbeat merge: when the assignee is tool-contained,
 * an issue override keeps only the model and effort keys, whoever wrote it.
 * Returns the override config unchanged for an agent without containment.
 */
export function restrictIssueAdapterOverrideConfigForAgent(
  overrideAdapterConfig: Record<string, unknown> | null,
  agentAdapterConfig: unknown,
): Record<string, unknown> | null {
  if (!overrideAdapterConfig || !hasAgentToolContainment(agentAdapterConfig)) return overrideAdapterConfig;
  const kept = Object.fromEntries(
    Object.entries(overrideAdapterConfig).filter(([key]) => AGENT_ISSUE_ADAPTER_OVERRIDE_KEYS.has(key)),
  );
  return Object.keys(kept).length > 0 ? kept : null;
}
