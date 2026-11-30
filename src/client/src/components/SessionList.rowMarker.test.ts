// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionInfo } from "../api";
import { SessionList } from "./SessionList";

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("row color marker (rbowen row-marker)", () => {
  it("tap reports the dark red mark via onSetRowColor, second tap clears it", async () => {
    const set = vi.fn();
    const list = await mount([session("s1")], { onSetRowColor: set });
    const marker = markerFor(list, "s1");

    marker.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    marker.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    await list.updateComplete;

    expect(set).toHaveBeenCalledWith("s1", "#5c1616");

    list.rowColors = { s1: "#5c1616" };
    await list.updateComplete;
    marker.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    marker.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    await list.updateComplete;

    expect(set).toHaveBeenLastCalledWith("s1", undefined);
  });

  it("a 0.5s hold opens the palette, a swatch click sets that color and closes it", async () => {
    vi.useFakeTimers();
    const set = vi.fn();
    const list = await mount([session("s1")], { onSetRowColor: set });
    const marker = markerFor(list, "s1");

    marker.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    vi.advanceTimersByTime(499);
    expect(list.shadowRoot?.querySelector(".color-menu-panel")).toBeNull();

    vi.advanceTimersByTime(1);
    await list.updateComplete;
    const panel = list.shadowRoot?.querySelector(".color-menu-panel");
    if (!panel) throw new Error("Hold did not open the color palette");
    const swatches = [...panel.querySelectorAll<HTMLButtonElement>(".color-swatch")];
    expect(swatches.length).toBe(7);

    // The completed hold must not also toggle dark red on pointerup.
    marker.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));

    const teal = swatches.find((swatch) => swatch.title === "Teal");
    if (!teal) throw new Error("Missing teal swatch");
    teal.click();
    await list.updateComplete;
    expect(set).toHaveBeenCalledWith("s1", "#0f5257");
    expect(list.shadowRoot?.querySelector(".color-menu-panel")).toBeNull();
  });

  it("a quick tap never opens the palette", async () => {
    vi.useFakeTimers();
    const list = await mount([session("s1")]);
    const marker = markerFor(list, "s1");

    marker.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    marker.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    vi.advanceTimersByTime(1000);
    await list.updateComplete;
    expect(list.shadowRoot?.querySelector(".color-menu-panel")).toBeNull();
  });

  it("renders marks passed via the rowColors property and tints the row", async () => {
    const list = await mount([session("s1")], { rowColors: { s1: "#1e4d2b" } });
    expect(rowColor(list, "s1")).toBe("#1e4d2b");
    expect(list.shadowRoot?.querySelector(".action-row.marker-colored")).not.toBeNull();
    expect(list.shadowRoot?.querySelector(".row-color-marker.marked")).not.toBeNull();
  });

  it("selected row keeps the selection colour, not the marker tint (rbowen)", async () => {
    const list = await mount([session("s1")], { rowColors: { s1: "#1e4d2b" } });
    list.selected = session("s1");
    await list.updateComplete;
    expect(list.shadowRoot?.querySelector(".action-row.marker-colored.selected")).not.toBeNull();
    const css = [...(list.shadowRoot?.adoptedStyleSheets ?? [])].flatMap((sheet) => Array.from(sheet.cssRules, (rule) => rule.cssText)).join("\n");
    expect(css).toMatch(/marker-colored:not\(\.selected\)/);
  });

  it("a marked square shows the selected colour with a white glow border on dark marks (rbowen)", async () => {
    const list = await mount([session("s1")], { rowColors: { s1: "#5c1616" } });
    await list.updateComplete;
    const marker = markerFor(list, "s1");
    expect(marker.classList.contains("marked")).toBe(true);
    const row = rowFor(list, "s1");
    expect(row.getAttribute("style")).toContain("--row-marker-bg:#5c1616");
    expect(row.getAttribute("style")).toContain("--row-marker-border-color:rgb(255 255 255 / 0.95)");
    expect(row.getAttribute("style")).toContain("--row-marker-glow:0 0 6px 1px rgb(255 255 255 / 0.75)");
    const css = [...(list.shadowRoot?.adoptedStyleSheets ?? [])].flatMap((sheet) => Array.from(sheet.cssRules, (rule) => rule.cssText)).join("\n");
    expect(css).toMatch(/row-color-marker\.marked/);
  });

  it("light marks swap the white glow for a rich navy border for contrast (rbowen)", async () => {
    const list = await mount([session("s1")], { rowColors: { s1: "#b5ad8a" } });
    await list.updateComplete;
    const row = rowFor(list, "s1");
    expect(row.getAttribute("style")).toContain("--row-marker-border-color:#1e40af");
    expect(row.getAttribute("style")).toContain("--row-marker-glow:none");
  });
});

async function mount(sessions: SessionInfo[], properties: { rowColors?: Record<string, string>; onSetRowColor?: (sessionId: string, color: string | undefined) => void } = {}): Promise<SessionList> {
  const list = new SessionList();
  list.sessions = sessions;
  if (properties.rowColors !== undefined) list.rowColors = properties.rowColors;
  if (properties.onSetRowColor !== undefined) list.onSetRowColor = properties.onSetRowColor;
  document.body.append(list);
  await list.updateComplete;
  return list;
}

function rowFor(list: SessionList, sessionId: string): HTMLElement {
  const row = [...(list.shadowRoot?.querySelectorAll<HTMLElement>(".action-row") ?? [])].find((candidate) => candidate.title === `/sessions/${sessionId}.jsonl`);
  if (!row) throw new Error(`Missing row for ${sessionId}`);
  return row;
}

function markerFor(list: SessionList, sessionId: string): HTMLButtonElement {
  const marker = rowFor(list, sessionId).querySelector<HTMLButtonElement>(".row-color-marker");
  if (!marker) throw new Error(`Missing row marker for ${sessionId}`);
  return marker;
}

function rowColor(list: SessionList, sessionId: string): string | undefined {
  return list.rowColorFor(sessionId);
}

function session(id: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id,
    path: `/sessions/${id}.jsonl`,
    cwd: "/workspace",
    created: "2026-06-09T00:00:00.000Z",
    modified: "2026-06-09T00:00:00.000Z",
    messageCount: 1,
    firstMessage: id,
    ...overrides,
  };
}
