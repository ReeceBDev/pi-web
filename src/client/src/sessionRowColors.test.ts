import { describe, expect, it, vi } from "vitest";
import { SESSION_ROW_COLOR_LIMIT, type SessionRowColorEvent } from "../../shared/apiTypes";
import { SessionRowColorsController, sessionRowColorsFromRaw } from "./sessionRowColors";

class MemoryStorage {
  private readonly values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

function rowColorsApi(overrides: { rowColors?: (machineId: string) => Promise<{ colors: Record<string, string> }>; setRowColor?: (sessionId: string, color: string | null, machineId: string) => Promise<SessionRowColorEvent> } = {}) {
  return {
    rowColors: overrides.rowColors ?? (() => Promise.resolve({ colors: {} })),
    setRowColor: overrides.setRowColor ?? ((sessionId: string, color: string | null) => Promise.resolve({ type: "sessions.rowColor" as const, sessionId, color })),
  };
}

describe("sessionRowColorsFromRaw", () => {
  it("parses cached marks and drops malformed entries", () => {
    expect(sessionRowColorsFromRaw(JSON.stringify({ s1: "#5c1616", s2: "red", s3: 42, "": "#0f5257" }))).toEqual({ s1: "#5c1616" });
    expect(sessionRowColorsFromRaw("not json")).toEqual({});
    expect(sessionRowColorsFromRaw(null)).toEqual({});
    expect(sessionRowColorsFromRaw("42")).toEqual({});
  });
});

describe("SessionRowColorsController", () => {
  it("caches marks per machine in localStorage for instant render", async () => {
    const storage = new MemoryStorage();
    storage.setItem("pi-web.sessionRowColors", JSON.stringify({ s1: "#5c1616" }));
    storage.setItem("pi-web.sessionRowColors.remote", JSON.stringify({ s2: "#0f5257" }));
    const controller = new SessionRowColorsController({ api: rowColorsApi(), storage });

    expect(controller.rowColors("local")).toEqual({ s1: "#5c1616" });
    expect(controller.rowColors("remote")).toEqual({ s2: "#0f5257" });
    expect(controller.rowColors("unknown")).toEqual({});

    // A mark lands in the machine's cache immediately, before any server round-trip.
    await controller.set("s3", "#1e4d2b", "local");
    expect(JSON.parse(storage.getItem("pi-web.sessionRowColors") ?? "{}")).toEqual({ s1: "#5c1616", s3: "#1e4d2b" });
  });

  it("refresh replaces state from the snapshot, writes the cache, and fires onChange", async () => {
    const storage = new MemoryStorage();
    const onChange = vi.fn();
    const controller = new SessionRowColorsController({ api: rowColorsApi({ rowColors: () => Promise.resolve({ colors: { s1: "#5c1616" } }) }), storage, onChange });

    await controller.refresh("local");

    expect(controller.rowColors("local")).toEqual({ s1: "#5c1616" });
    expect(JSON.parse(storage.getItem("pi-web.sessionRowColors") ?? "{}")).toEqual({ s1: "#5c1616" });
    expect(onChange).toHaveBeenCalledWith("local");
  });

  it("applies live events and keeps the cache current", () => {
    const storage = new MemoryStorage();
    storage.setItem("pi-web.sessionRowColors", JSON.stringify({ s1: "#5c1616", s2: "#0f5257" }));
    const onChange = vi.fn();
    const controller = new SessionRowColorsController({ api: rowColorsApi(), storage, onChange });

    controller.applyEvent("local", { type: "sessions.rowColor", sessionId: "s1", color: "#1e4d2b" });
    controller.applyEvent("local", { type: "sessions.rowColor", sessionId: "s2", color: null });

    expect(controller.rowColors("local")).toEqual({ s1: "#1e4d2b" });
    expect(JSON.parse(storage.getItem("pi-web.sessionRowColors") ?? "{}")).toEqual({ s1: "#1e4d2b" });
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("set is optimistic and reverts the previous colour on failure", async () => {
    const storage = new MemoryStorage();
    const onBackgroundError = vi.fn();
    const setRowColor = vi.fn().mockResolvedValueOnce({ type: "sessions.rowColor", sessionId: "s1", color: "#5c1616" }).mockRejectedValueOnce(new Error("daemon down")).mockResolvedValue({ type: "sessions.rowColor", sessionId: "s1", color: "#0f5257" });
    const controller = new SessionRowColorsController({ api: rowColorsApi({ setRowColor }), storage, onBackgroundError });
    await controller.set("s1", "#5c1616", "local");

    await controller.set("s1", "#0f5257", "local");
    expect(controller.rowColors("local")).toEqual({ s1: "#5c1616" });
    expect(JSON.parse(storage.getItem("pi-web.sessionRowColors") ?? "{}")).toEqual({ s1: "#5c1616" });
    expect(onBackgroundError).toHaveBeenCalledWith("set", "local", expect.any(Error));

    await controller.set("s1", "#0f5257", "local");
    expect(controller.rowColors("local")).toEqual({ s1: "#0f5257" });
  });

  it("a stale snapshot that races a local change is dropped", async () => {
    let releaseSnapshot: ((value: { colors: Record<string, string> }) => void) | undefined;
    const controller = new SessionRowColorsController({
      api: rowColorsApi({ rowColors: () => new Promise((resolve) => { releaseSnapshot = resolve; }) }),
      storage: new MemoryStorage(),
    });
    const refreshing = controller.refresh("local");
    await controller.set("s1", "#5c1616", "local");

    releaseSnapshot?.({ colors: { s9: "#0f5257" } });
    await refreshing;

    expect(controller.rowColors("local")).toEqual({ s1: "#5c1616" });
  });

  it("the first snapshot with an empty server store pushes cached legacy marks to the daemon", async () => {
    const storage = new MemoryStorage();
    storage.setItem("pi-web.sessionRowColors", JSON.stringify({ s1: "#5c1616", s2: "#0f5257" }));
    const setRowColor = vi.fn<(sessionId: string, color: string | null) => Promise<SessionRowColorEvent>>()
      .mockImplementation((sessionId: string, color: string | null) => Promise.resolve({ type: "sessions.rowColor", sessionId, color }));
    const controller = new SessionRowColorsController({ api: rowColorsApi({ setRowColor }), storage });

    await controller.refresh("local");

    expect(setRowColor.mock.calls.map((call) => call[0])).toEqual(["s1", "s2"]);
    expect(controller.rowColors("local")).toEqual({ s1: "#5c1616", s2: "#0f5257" });
    expect(JSON.parse(storage.getItem("pi-web.sessionRowColors") ?? "{}")).toEqual({ s1: "#5c1616", s2: "#0f5257" });
  });

  it("migration runs once: a later empty snapshot does not re-push and clears stale marks", async () => {
    const storage = new MemoryStorage();
    storage.setItem("pi-web.sessionRowColors", JSON.stringify({ s1: "#5c1616" }));
    let snapshot: Record<string, string> = {};
    const controller = new SessionRowColorsController({
      api: rowColorsApi({ rowColors: () => Promise.resolve({ colors: snapshot }) }),
      storage,
    });

    await controller.refresh("local");
    expect(controller.rowColors("local")).toEqual({ s1: "#5c1616" });

    snapshot = {};
    await controller.refresh("local");
    expect(controller.rowColors("local")).toEqual({});
    expect(JSON.parse(storage.getItem("pi-web.sessionRowColors") ?? "{}")).toEqual({});
  });

  it("migration drops cached marks the daemon rejects", async () => {
    const storage = new MemoryStorage();
    storage.setItem("pi-web.sessionRowColors", JSON.stringify({ s1: "#5c1616", s2: "#0f5257" }));
    const onBackgroundError = vi.fn();
    const setRowColor = vi.fn()
      .mockResolvedValueOnce({ type: "sessions.rowColor", sessionId: "s1", color: "#5c1616" })
      .mockRejectedValueOnce(new Error("full"));
    const controller = new SessionRowColorsController({ api: rowColorsApi({ setRowColor }), storage, onBackgroundError });

    await controller.refresh("local");

    expect(controller.rowColors("local")).toEqual({ s1: "#5c1616" });
    expect(onBackgroundError).toHaveBeenCalledWith("set", "local", expect.any(Error));
  });

  it("refresh failures report through onBackgroundError and keep the cached state", async () => {
    const storage = new MemoryStorage();
    storage.setItem("pi-web.sessionRowColors", JSON.stringify({ s1: "#5c1616" }));
    const onBackgroundError = vi.fn();
    const controller = new SessionRowColorsController({
      api: rowColorsApi({ rowColors: () => Promise.reject(new Error("offline")) }),
      storage,
      onBackgroundError,
    });

    await controller.refresh("local");

    expect(controller.rowColors("local")).toEqual({ s1: "#5c1616" });
    expect(onBackgroundError).toHaveBeenCalledWith("refresh", "local", expect.any(Error));
  });

  it("caches stay bounded at the daemon mark limit", async () => {
    const storage = new MemoryStorage();
    const flood: Record<string, string> = {};
    for (let index = 0; index < SESSION_ROW_COLOR_LIMIT + 50; index += 1) flood[`s${String(index)}`] = "#5c1616";
    const controller = new SessionRowColorsController({ api: rowColorsApi({ rowColors: () => Promise.resolve({ colors: flood }) }), storage });

    await controller.refresh("local");

    expect(Object.keys(controller.rowColors("local")).length).toBe(SESSION_ROW_COLOR_LIMIT);
  });
});
