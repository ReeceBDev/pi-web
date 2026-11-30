import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { piWebDataDir } from "../../config.js";
import { SESSION_ROW_COLOR_LIMIT, SESSION_ROW_COLOR_SESSION_ID_MAX_LENGTH } from "../../shared/apiTypes.js";

const ROW_COLOR_STATE_VERSION = 1;
const ROW_COLOR_FILE_MODE = 0o600;

export interface SessionRowColorPersistedState {
  version: typeof ROW_COLOR_STATE_VERSION;
  colors: Record<string, string>;
}

/**
 * A mark colour is one fixed palette swatch: exactly `#rrggbb`. Everything
 * else is rejected before it can reach the store or an event.
 */
export function isRowColorHex(value: unknown): value is string {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);
}

export function isRowColorSessionId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= SESSION_ROW_COLOR_SESSION_ID_MAX_LENGTH;
}

export function defaultSessionRowColorFilePath(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
  return join(piWebDataDir(env, cwd), "session-row-colors.json");
}

/**
 * Daemon-owned durable store for per-session row marks (rbowen row-marker).
 * One flat id-to-colour map, last write wins: a mark is user-set UI state, not
 * derived history, so unlike the unread catalog it needs no epochs or orders.
 * Writes are queued and land via atomic rename, so a crash never tears the file.
 */
export class SessionRowColorStore {
  private operationQueue: Promise<void> = Promise.resolve();
  private colors: Record<string, string> = {};
  private loaded = false;

  constructor(
    private readonly filePath = defaultSessionRowColorFilePath(),
  ) {}

  async load(): Promise<void> {
    let state: SessionRowColorPersistedState;
    try {
      state = parseRowColorState(await readFile(this.filePath, "utf8"));
    } catch (error: unknown) {
      if (!isNodeErrorWithCode(error, "ENOENT")) throw error;
      state = { version: ROW_COLOR_STATE_VERSION, colors: {} };
    }
    this.colors = state.colors;
    this.loaded = true;
  }

  /** The full current mark map; every device's snapshot source. */
  snapshot(): Record<string, string> {
    return { ...this.colors };
  }

  /**
   * Apply one mark (or clear with `undefined`), persist, and return the applied
   * colour (null for a clear) for the broadcast event.
   */
  async set(sessionId: string, color: string | undefined): Promise<string | null> {
    if (!this.loaded) throw new Error("Session row color store was not loaded");
    return this.exclusive(async () => {
      if (color === undefined) {
        if (!(sessionId in this.colors)) return null;
        const cleared = Object.fromEntries(Object.entries(this.colors).filter(([id]) => id !== sessionId));
        await this.write({ version: ROW_COLOR_STATE_VERSION, colors: cleared });
        this.colors = cleared;
        return null;
      }
      if (!isRowColorSessionId(sessionId)) throw new Error("Session id is missing or too long for a row mark");
      if (!isRowColorHex(color)) throw new Error("Row mark colour must be a #rrggbb hex value");
      if (!(sessionId in this.colors) && Object.keys(this.colors).length >= SESSION_ROW_COLOR_LIMIT) {
        throw new Error("Row mark store is full; clear unused marks before adding new ones");
      }
      const marked = { ...this.colors, [sessionId]: color };
      await this.write({ version: ROW_COLOR_STATE_VERSION, colors: marked });
      this.colors = marked;
      return color;
    });
  }

  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.operationQueue;
    let release = (): void => undefined;
    this.operationQueue = new Promise<void>((resolve) => { release = resolve; });
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private async write(state: SessionRowColorPersistedState): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tempPath = join(dirname(this.filePath), `.${basename(this.filePath)}.${String(process.pid)}.${Date.now().toString()}.${randomUUID()}.tmp`);
    try {
      await writeFile(tempPath, `${JSON.stringify(state)}\n`, { encoding: "utf8", mode: ROW_COLOR_FILE_MODE });
      await rename(tempPath, this.filePath);
    } catch (error: unknown) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
  }
}

/** Malformed persisted entries are dropped, not fatal: marks are cosmetic. */
function parseRowColorState(raw: string): SessionRowColorPersistedState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { version: ROW_COLOR_STATE_VERSION, colors: {} };
  }
  if (typeof parsed !== "object" || parsed === null || !("colors" in parsed)) return { version: ROW_COLOR_STATE_VERSION, colors: {} };
  const rawColors: unknown = parsed.colors;
  if (typeof rawColors !== "object" || rawColors === null) return { version: ROW_COLOR_STATE_VERSION, colors: {} };
  const colors: Record<string, string> = {};
  for (const [sessionId, color] of Object.entries(rawColors)) {
    if (isRowColorSessionId(sessionId) && isRowColorHex(color)) colors[sessionId] = color;
  }
  return { version: ROW_COLOR_STATE_VERSION, colors };
}

function isNodeErrorWithCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
