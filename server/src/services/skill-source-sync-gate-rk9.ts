import type { Db, projectWorkspaces } from "@paperclipai/db";
import { conflict } from "../errors.js";
import { detachProjectSkillSource, enqueueProjectSkillSource } from "./project-skill-source-bindings.js";

/**
 * RK9 Custom (RK9-705): upstream v2026.1106.0 reads GitHub on its own. It imports skills from every
 * project repository that is attached or changed, and it refreshes installed sources on a timer.
 * An imported skill is text that agents follow, so a repository change would reach agents without a
 * person's decision. The fork keeps this off; the operator opts in with
 * PAPERCLIP_SKILL_SOURCE_SYNC_ENABLED=true. A person can still import and refresh a source by hand.
 */
export function skillSourceAutoSyncEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PAPERCLIP_SKILL_SOURCE_SYNC_ENABLED?.trim().toLowerCase() === "true";
}

/** Call inside the workspace mutation transaction, in place of `enqueueProjectSkillSource`. */
export async function bindProjectSkillSource(tx: Db, workspace: typeof projectWorkspaces.$inferSelect): Promise<void> {
  if (skillSourceAutoSyncEnabled()) {
    await enqueueProjectSkillSource(tx, workspace);
    return;
  }
  // The repository of the workspace changed: an earlier binding must not keep granting access to it.
  await detachProjectSkillSource(tx, workspace.companyId, workspace.id);
}

/** Without the worker a requested project import would stay "queued" for ever, so refuse it. */
export function assertSkillSourceAutoSyncEnabled(): void {
  if (skillSourceAutoSyncEnabled()) return;
  throw conflict(
    "Automatic project skill import is off on this instance. Import the repository from Skills instead, or set PAPERCLIP_SKILL_SOURCE_SYNC_ENABLED=true.",
    { code: "skill_source_sync_disabled" },
  );
}
