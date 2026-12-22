// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
import { ChatView } from "./ChatView";
import type { HandoffBanner } from "./HandoffBanner";

afterEach(() => { document.body.replaceChildren(); localStorage.clear(); });

/** rbowen (handoff-banner): the relay handoff renders as its own always-open
 * banner, never inside a collapsed event group and never as a plain tool card. */
it("renders the relay handoff as a standalone banner outside collapsed groups", async () => {
  const view = new ChatView();
  view.sessionId = "handoff-session";
  view.messages = [
    { role: "tool", parts: [{ type: "toolExecution", toolCallId: "t1", toolName: "bash", summary: "ls", status: "success", resultText: "ok" }] },
    { role: "tool", parts: [{ type: "toolExecution", toolCallId: "t2", toolName: "relay_handoff", summary: "/h/doc.md", args: { handoffPath: "/h/doc.md" }, status: "success", resultText: "Handoff recorded: /h/doc.md" }] },
  ];
  document.body.append(view);
  await view.updateComplete;

  const banner = view.renderRoot.querySelector<HandoffBanner>("handoff-banner");
  expect(banner).not.toBeNull();
  expect(banner?.closest("details")).toBeNull();
  expect(banner?.execution?.toolName).toBe("relay_handoff");
  expect(banner?.execution?.resultText).toContain("Handoff recorded");

  // The plain tool line stays a collapsible event group; the banner sits outside it.
  const collapsedGroup = view.renderRoot.querySelector("details");
  expect(collapsedGroup).not.toBeNull();
  expect(collapsedGroup?.querySelector("handoff-banner")).toBeNull();
});
