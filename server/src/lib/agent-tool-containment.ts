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
