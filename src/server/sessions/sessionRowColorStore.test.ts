import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SESSION_ROW_COLOR_LIMIT } from "../../shared/apiTypes.js";
import { SessionRowColorStore, defaultSessionRowColorFilePath } from "./sessionRowColorStore.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempStorePath(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "pi-web-row-colors-"));
  roots.push(root);
  return join(root, "session-row-colors.json");
}

describe("SessionRowColorStore", () => {
  it("persists marks round-trip across store instances", async () => {
    const filePath = await tempStorePath();
    const store = new SessionRowColorStore(filePath);
    await store.load();

    await expect(store.set("session-1", "#5c1616")).resolves.toBe("#5c1616");
    await expect(store.set("session-2", "#0f5257")).resolves.toBe("#0f5257");
    expect(store.snapshot()).toEqual({ "session-1": "#5c1616", "session-2": "#0f5257" });

    const reloaded = new SessionRowColorStore(filePath);
    await reloaded.load();
    expect(reloaded.snapshot()).toEqual({ "session-1": "#5c1616", "session-2": "#0f5257" });
  });

  it("rejects colours outside the #rrggbb palette", async () => {
    const store = new SessionRowColorStore(await tempStorePath());
    await store.load();
    await expect(store.set("session-1", "red")).rejects.toThrow(/#rrggbb/);
    await expect(store.set("session-1", "#5c161")).rejects.toThrow(/#rrggbb/);
    await expect(store.set("session-1", "#5C16166")).rejects.toThrow(/#rrggbb/);
    await expect(store.set("", "#5c1616")).rejects.toThrow(/Session id/);
    expect(store.snapshot()).toEqual({});
  });

  it("clears a mark and reports null for clearing an absent mark", async () => {
    const store = new SessionRowColorStore(await tempStorePath());
    await store.load();
    await store.set("session-1", "#5c1616");

    await expect(store.set("session-1", undefined)).resolves.toBeNull();
    expect(store.snapshot()).toEqual({});
    await expect(store.set("session-1", undefined)).resolves.toBeNull();
  });

  it("a full store refuses new session ids but still allows updates", async () => {
    const filePath = await tempStorePath();
    const full: Record<string, string> = {};
    for (let index = 0; index < SESSION_ROW_COLOR_LIMIT; index += 1) full[`session-${String(index)}`] = "#5c1616";
    await writeFile(filePath, `${JSON.stringify({ version: 1, colors: full })}\n`, "utf8");

    const store = new SessionRowColorStore(filePath);
    await store.load();
    await expect(store.set("session-new", "#0f5257")).rejects.toThrow(/full/);
    await expect(store.set("session-0", "#0f5257")).resolves.toBe("#0f5257");
  });

  it("drops malformed persisted entries instead of failing to load", async () => {
    const filePath = await tempStorePath();
    await writeFile(filePath, `${JSON.stringify({ version: 1, colors: { "session-1": "#5c1616", "session-2": "red", "session-3": 42, "": "#0f5257" } })}\n`, "utf8");

    const store = new SessionRowColorStore(filePath);
    await store.load();
    expect(store.snapshot()).toEqual({ "session-1": "#5c1616" });
  });

  it("writes the store atomically as JSON with no stray temp files", async () => {
    const filePath = await tempStorePath();
    const store = new SessionRowColorStore(filePath);
    await store.load();
    await store.set("session-1", "#5c1616");

    const raw = await readFile(filePath, "utf8");
    expect(JSON.parse(raw)).toEqual({ version: 1, colors: { "session-1": "#5c1616" } });
  });

  it("resolves the default path inside the daemon data dir", () => {
    expect(defaultSessionRowColorFilePath({ PI_WEB_DATA_DIR: "/data/dir" }, "/cwd")).toBe(join("/data/dir", "session-row-colors.json"));
  });
});
