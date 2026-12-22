// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { HandoffBanner } from "./HandoffBanner";
import type { ToolExecutionPart } from "./shared";

afterEach(() => { document.body.replaceChildren(); });

const recorded: ToolExecutionPart = {
  type: "toolExecution",
  toolCallId: "call-1",
  toolName: "relay_handoff",
  summary: "/handoffs/doc.md",
  args: { handoffPath: "/handoffs/2026-12-22-task-handoff.md", sections: "3-5" },
  status: "success",
  resultText: "Handoff recorded: /handoffs/2026-12-22-task-handoff.md — the run ends now; the successor will be spawned with this document.",
};

function rootOf(element: HandoffBanner): ShadowRoot {
  const root = element.shadowRoot;
  if (!(root instanceof ShadowRoot)) throw new Error("shadow root missing");
  return root;
}

async function mount(execution?: ToolExecutionPart, pending = false): Promise<HandoffBanner> {
  const element = new HandoffBanner();
  if (execution !== undefined) element.execution = execution;
  element.pending = pending;
  document.body.appendChild(element);
  await element.updateComplete;
  return element;
}

describe("HandoffBanner", () => {
  it("renders a recorded handoff with its document path and confirmation, nothing collapsed", async () => {
    const element = await mount(recorded);
    const root = rootOf(element);
    expect(root.querySelector("strong")?.textContent).toContain("Handoff recorded");
    expect(root.querySelector("code.handoff-path")?.textContent).toBe("/handoffs/2026-12-22-task-handoff.md");
    expect(root.querySelector(".handoff-note")?.textContent).toContain("the successor will be spawned");
    expect(root.querySelector("details")).toBeNull();
    expect(root.querySelector(".handoff.recorded")).not.toBeNull();
  });

  it("renders a failed handoff distinctly", async () => {
    const element = await mount({ ...recorded, status: "error", resultText: "relay_handoff refused: could not write the composed handoff document." });
    const root = rootOf(element);
    expect(root.querySelector("strong")?.textContent).toContain("Handoff failed");
    expect(root.querySelector(".handoff.failed")).not.toBeNull();
    expect(root.querySelector(".handoff-note")?.textContent).toContain("could not write");
  });

  it("renders the pending call before any result lands", async () => {
    const element = await mount(undefined, true);
    const root = rootOf(element);
    expect(root.querySelector("strong")?.textContent).toContain("Recording handoff…");
    expect(root.querySelector("code.handoff-path")).toBeNull();
    expect(root.querySelector(".handoff-note")).toBeNull();
  });

  it("renders a blocked-but-recorded handoff as recorded — the harness marks the stop as an error result", async () => {
    const element = await mount({ ...recorded, status: "error" as const });
    const root = rootOf(element);
    expect(root.querySelector("strong")?.textContent).toContain("Handoff recorded");
    expect(root.querySelector(".handoff.recorded")).not.toBeNull();
    expect(root.querySelector(".handoff.failed")).toBeNull();
  });
});
