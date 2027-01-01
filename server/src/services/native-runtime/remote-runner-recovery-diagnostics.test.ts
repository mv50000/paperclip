import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  REMOTE_RECOVERY_MARKER_READ_SCRIPT, REMOTE_RECOVERY_PROCESS_CHECK_SCRIPT,
  RemoteRunnerRecoveryError, readRemoteRunnerRecoveryError,
} from "./remote-runner-recovery-diagnostics.js";

function shellExit(script: string, args: string[]) {
  try {
    execFileSync("sh", ["-c", script, "recovery-test", ...args], { stdio: "pipe", timeout: 5_000 });
    return 0;
  } catch (error) {
    return (error as { status: number }).status;
  }
}

describe("remote recovery diagnostic shell receipts", () => {
  it("distinguishes missing, unsafe and valid marker reads without exposing their contents", async () => {
    const root = await mkdtemp(join(tmpdir(), "remote-recovery-read-"));
    const marker = join(root, "marker");
    try {
      expect(shellExit(REMOTE_RECOVERY_MARKER_READ_SCRIPT, [marker])).toBe(31);
      await writeFile(join(root, "target"), "private marker");
      await symlink(join(root, "target"), marker);
      expect(shellExit(REMOTE_RECOVERY_MARKER_READ_SCRIPT, [marker])).toBe(32);
      await rm(marker);
      await writeFile(marker, "private marker");
      expect(shellExit(REMOTE_RECOVERY_MARKER_READ_SCRIPT, [marker])).toBe(0);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("distinguishes a torn marker from a changed identity before signalling any process", async () => {
    const root = await mkdtemp(join(tmpdir(), "remote-recovery-check-"));
    const marker = join(root, "marker");
    const args = [marker, "nonce", "runner", String(process.pid)];
    try {
      expect(shellExit(REMOTE_RECOVERY_PROCESS_CHECK_SCRIPT, args)).toBe(41);
      await writeFile(marker, "nonce\n");
      expect(shellExit(REMOTE_RECOVERY_PROCESS_CHECK_SCRIPT, args)).toBe(43);
      await writeFile(marker, `other-nonce\n${process.pid}\n2026-10-14T00:00:00.000Z\nrunner\n`);
      expect(shellExit(REMOTE_RECOVERY_PROCESS_CHECK_SCRIPT, args)).toBe(44);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("reports a live process whose command line stays empty as not running", async () => {
    const root = await mkdtemp(join(tmpdir(), "remote-recovery-empty-"));
    const marker = join(root, "marker");
    const cmdline = join(root, "cmdline");
    try {
      await writeFile(marker, `nonce\n${process.pid}\n2026-10-14T00:00:00.000Z\nrunner\n`);
      await writeFile(cmdline, "");
      const script = REMOTE_RECOVERY_PROCESS_CHECK_SCRIPT.replaceAll('"/proc/$pid/cmdline"', JSON.stringify(cmdline));
      expect(shellExit(script, [marker, "nonce", "runner", String(process.pid)])).toBe(45);
      // A failed read of a live process proves nothing about an exit.
      await rm(cmdline);
      await mkdir(cmdline);
      expect(shellExit(script, [marker, "nonce", "runner", String(process.pid)])).toBe(1);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.runIf(process.platform === "linux")("tells a live Runner apart from a process with another runner id", async () => {
    const root = await mkdtemp(join(tmpdir(), "remote-recovery-live-"));
    const marker = join(root, "marker");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", "--runner-id", "runner"], { stdio: "ignore" });
    try {
      await once(child, "spawn");
      const check = async (runnerId: string) => {
        await writeFile(marker, `nonce\n${child.pid}\n2026-10-14T00:00:00.000Z\n${runnerId}\n`);
        return shellExit(REMOTE_RECOVERY_PROCESS_CHECK_SCRIPT, [marker, "nonce", runnerId, String(child.pid)]);
      };
      expect(await check("runner")).toBe(0);
      expect(await check("other-runner")).toBe(44);
    } finally {
      child.kill("SIGKILL");
      await rm(root, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "linux")("reports an unreaped zombie Runner as not running", async () => {
    const root = await mkdtemp(join(tmpdir(), "remote-recovery-zombie-"));
    const marker = join(root, "marker");
    // The parent execs `sleep`, which never waits for its children, so the killed child stays a zombie.
    const parent = spawn("sh", ["-c", 'sleep 60 >/dev/null & echo $!; exec sleep 60'], { stdio: ["ignore", "pipe", "ignore"] });
    let pid = 0;
    try {
      const [chunk] = await once(parent.stdout!, "data");
      pid = Number(String(chunk).trim());
      await vi.waitFor(() => expect(readFileSync(`/proc/${parent.pid}/cmdline`, "utf8")).toBe("sleep\x0060\x00"), { timeout: 5_000 });
      process.kill(pid, "SIGKILL");
      await vi.waitFor(() => expect(readFileSync(`/proc/${pid}/stat`, "utf8")).toContain(") Z "), { timeout: 5_000 });
      await writeFile(marker, `nonce\n${pid}\n2026-10-14T00:00:00.000Z\nrunner\n`);
      expect(() => process.kill(pid, 0)).not.toThrow();
      expect(shellExit(REMOTE_RECOVERY_PROCESS_CHECK_SCRIPT, [marker, "nonce", "runner", String(pid)])).toBe(45);
    } finally {
      parent.kill("SIGKILL");
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reads only closed labels through bounded causes and contains hostile getters", () => {
    const diagnostic = { stage: "process_verification", reason: "process_generation_changed" } as const;
    const error = new RemoteRunnerRecoveryError(diagnostic);
    expect(readRemoteRunnerRecoveryError(new Error("private outer text", { cause: error }))).toEqual(diagnostic);
    expect(readRemoteRunnerRecoveryError(Object.assign(new Error("private"), {
      code: error.code, remoteRunnerRecovery: { stage: "private", reason: "process_generation_changed" },
    }))).toBeNull();
    expect(readRemoteRunnerRecoveryError(Object.defineProperty({}, "code", { get() { throw new Error("private"); } }))).toBeNull();
    const cyclic: { cause?: unknown } = {};
    cyclic.cause = cyclic;
    expect(readRemoteRunnerRecoveryError(cyclic)).toBeNull();
  });

  it("reports a retired owned child as unavailable before checking its command line", async () => {
    const root = await mkdtemp(join(tmpdir(), "remote-recovery-retired-"));
    const marker = join(root, "marker");
    const pid = execFileSync("sh", ["-c", "printf '%s' $$"], { encoding: "utf8" }).trim();
    try {
      await writeFile(marker, `nonce\n${pid}\n2026-10-14T00:00:00.000Z\nrunner\n`);
      expect(shellExit(REMOTE_RECOVERY_PROCESS_CHECK_SCRIPT, [marker, "nonce", "runner", pid])).toBe(45);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
