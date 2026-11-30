// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatView } from "./ChatView";

const frames = new Map<number, FrameRequestCallback>();
let nextFrame = 0;

beforeEach(() => {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
});

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  frames.clear();
  vi.unstubAllGlobals();
});

function flushFrame() {
  const pending = [...frames.values()];
  frames.clear();
  for (const callback of pending) callback(0);
}

function rect(top: number, bottom: number): DOMRect {
  return { top, bottom, height: bottom - top, width: 0, left: 0, right: 0, x: 0, y: 0, toJSON: () => "" };
}

async function mountedView(sessionId: string, geometry?: { scrollHeight?: number }) {
  const view = new ChatView();
  view.sessionId = sessionId;
  view.messages = [
    { role: "user", parts: [{ type: "text", text: "one" }] },
    { role: "assistant", parts: [{ type: "text", text: "two" }] },
  ];
  document.body.append(view);
  await view.updateComplete;
  flushFrame();
  await view.updateComplete;
  const scroller = view.renderRoot.querySelector<HTMLDivElement>(".chat");
  if (scroller === null) throw new Error("Expected chat scroller");
  stubChatGeometry(scroller, geometry?.scrollHeight ?? 6000);
  return { view, scroller };
}

// happy-dom does no layout; stub geometry so the transcript is taller than the viewport.
function stubChatGeometry(scroller: HTMLDivElement, scrollHeight: number) {
  Object.defineProperties(scroller, { clientHeight: { value: 300 }, scrollHeight: { value: scrollHeight } });
  vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(rect(0, 300));
}

// Anchor nodes are re-created on session switch, so stub their geometry only
// after the switch has rendered, then run the scheduled restore frame.
async function switchSession(view: ChatView, sessionId: string, lastAnchorTop?: number, lastAnchorHeight = 400) {
  view.sessionId = sessionId;
  await view.updateComplete;
  if (lastAnchorTop !== undefined) {
    const anchors = view.renderRoot.querySelectorAll<HTMLElement>("[data-scroll-anchor-id]");
    const last = anchors[anchors.length - 1];
    if (last === undefined) throw new Error("Expected scroll anchors");
    stubAnchorAt(view, last, lastAnchorTop, lastAnchorHeight);
  }
  flushFrame();
  await view.updateComplete;
}

// A real browser reports viewport-relative rects that move with the scroll;
// the settle loop re-reads rects every frame, so the stub must be dynamic too.
function stubAnchorAt(view: ChatView, element: HTMLElement, docTop: number, height = 400) {
  const scroller = view.renderRoot.querySelector<HTMLDivElement>(".chat");
  if (scroller === null) throw new Error("Expected chat scroller");
  vi.spyOn(element, "getBoundingClientRect").mockImplementation(() => rect(docTop - scroller.scrollTop, docTop + height - scroller.scrollTop));
}

function liveStatus(sessionId: string, pendingMessageCount = 0) {
  return {
    sessionId, isStreaming: pendingMessageCount === 0, isCompacting: false, isBashRunning: false,
    pendingMessageCount, queuedMessages: [], cost: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

describe("ChatView task-entry scroll (rbowen)", () => {
  it("tab into an idle task puts the newest message at the top of the screen, unpinned", async () => {
    const { view, scroller } = await mountedView("idle-a");
    await switchSession(view, "idle-b", 5600);
    expect(scroller.scrollTop).toBe(5600);
    expect(view.renderRoot.querySelector(".jump-to-bottom")).not.toBeNull();
  });

  it("tab into a live task pins to the bottom and follows", async () => {
    const { view, scroller } = await mountedView("live-a");
    view.status = liveStatus("live-b");
    await switchSession(view, "live-b");
    expect(scroller.scrollTop).toBe(6000);
    expect(view.renderRoot.querySelector(".jump-to-bottom")).toBeNull();
  });

  it("queued prompts count as live: the task pins to the bottom", async () => {
    const { view, scroller } = await mountedView("queued-a");
    view.status = liveStatus("queued-b", 1);
    await switchSession(view, "queued-b");
    expect(scroller.scrollTop).toBe(6000);
    expect(view.renderRoot.querySelector(".jump-to-bottom")).toBeNull();
  });

  it("a newest message that fits the screen lands at the true bottom, never past the end", async () => {
    const { view, scroller } = await mountedView("short-a", { scrollHeight: 1000 });
    await switchSession(view, "short-b", 900, 100);
    expect(scroller.scrollTop).toBe(700);
    expect(view.renderRoot.querySelector(".jump-to-bottom")).toBeNull();
  });

  it("a first open with an empty transcript lands on the newest message once it arrives", async () => {
    const view = new ChatView();
    view.sessionId = "fresh-a";
    view.messages = [];
    document.body.append(view);
    await view.updateComplete;
    flushFrame();
    await view.updateComplete;
    const scroller = view.renderRoot.querySelector<HTMLDivElement>(".chat");
    if (scroller === null) throw new Error("Expected chat scroller");
    stubChatGeometry(scroller, 6000);
    view.messages = [
      { role: "user", parts: [{ type: "text", text: "one" }] },
      { role: "assistant", parts: [{ type: "text", text: "two" }] },
    ];
    await view.updateComplete;
    const anchors = view.renderRoot.querySelectorAll<HTMLElement>("[data-scroll-anchor-id]");
    const last = anchors[anchors.length - 1];
    if (last === undefined) throw new Error("Expected scroll anchors");
    stubAnchorAt(view, last, 5600);
    flushFrame();
    await view.updateComplete;
    expect(scroller.scrollTop).toBe(5600);
    expect(view.renderRoot.querySelector(".jump-to-bottom")).not.toBeNull();
  });

  it("a message arriving after entry re-lands the newest line", async () => {
    const { view, scroller } = await mountedView("stale-a");
    await switchSession(view, "stale-b", 2600);
    expect(scroller.scrollTop).toBe(2600);
    view.messages = [...view.messages, { role: "assistant", parts: [{ type: "text", text: "three" }] }];
    await view.updateComplete;
    const anchors = view.renderRoot.querySelectorAll<HTMLElement>("[data-scroll-anchor-id]");
    const last = anchors[anchors.length - 1];
    if (last === undefined) throw new Error("Expected scroll anchors");
    // The new last anchor sits at document offset 5600.
    stubAnchorAt(view, last, 5600);
    flushFrame();
    await view.updateComplete;
    expect(scroller.scrollTop).toBe(5600);
  });

  it("scrolling after entry stops the re-alignment", async () => {
    const { view, scroller } = await mountedView("user-a");
    await switchSession(view, "user-b", 5600);
    expect(scroller.scrollTop).toBe(5600);
    scroller.scrollTop = 1000;
    scroller.dispatchEvent(new Event("scroll"));
    view.messages = [...view.messages, { role: "assistant", parts: [{ type: "text", text: "three" }] }];
    await view.updateComplete;
    flushFrame();
    await view.updateComplete;
    expect(scroller.scrollTop).toBe(1000);
  });

  it("late layout drift above the newest line is corrected within the settle window", async () => {
    const { view, scroller } = await mountedView("drift-a");
    await switchSession(view, "drift-b", 5600);
    expect(scroller.scrollTop).toBe(5600);
    // Content above shrank 400px after the placement write: the anchor moved
    // from document offset 5600 to 5100. The next settle frame re-lands it.
    const anchors = view.renderRoot.querySelectorAll<HTMLElement>("[data-scroll-anchor-id]");
    const last = anchors[anchors.length - 1];
    if (last === undefined) throw new Error("Expected scroll anchors");
    stubAnchorAt(view, last, 5100);
    flushFrame();
    expect(scroller.scrollTop).toBe(5100);
  });
});
