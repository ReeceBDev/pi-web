import { sessionsApi } from "./api";
import { SESSION_ROW_COLOR_LIMIT, type SessionRowColorEvent, type SessionRowColorsSnapshot } from "../../shared/apiTypes";

const ROW_COLORS_CACHE_KEY = "pi-web.sessionRowColors";

export interface SessionRowColorsApi {
  rowColors(machineId: string): Promise<SessionRowColorsSnapshot>;
  setRowColor(sessionId: string, color: string | null, machineId: string): Promise<SessionRowColorEvent>;
}

export interface SessionRowColorsControllerOptions {
  api?: SessionRowColorsApi | undefined;
  storage?: Pick<Storage, "getItem" | "setItem"> | undefined;
  onChange?: ((machineId: string) => void) | undefined;
  onBackgroundError?: ((operation: "refresh" | "set", machineId: string, error: unknown) => void) | undefined;
}

const ROW_COLOR_HEX = /^#[0-9a-fA-F]{6}$/;

/** Parse and sanitize a cached snapshot; malformed or non-string entries are dropped. */
export function sessionRowColorsFromRaw(raw: string | null | undefined): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw ?? "{}");
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null) return {};
  const colors: Record<string, string> = {};
  for (const [sessionId, color] of Object.entries(parsed)) {
    if (sessionId === "" || sessionId.length > 512) continue;
    if (typeof color === "string" && ROW_COLOR_HEX.test(color)) colors[sessionId] = color;
  }
  return colors;
}

function rowColorsCacheKey(machineId: string): string {
  return machineId === "local" ? ROW_COLORS_CACHE_KEY : `${ROW_COLORS_CACHE_KEY}.${machineId}`;
}

const defaultApi: SessionRowColorsApi = {
  rowColors: (machineId) => sessionsApi.rowColors(machineId),
  setRowColor: (sessionId, color, machineId) => sessionsApi.setRowColor(sessionId, color, machineId),
};

interface MachineRowColorsState {
  readonly machineId: string;
  colors: Record<string, string>;
  /** True once this machine's first snapshot has been reconciled (migration done). */
  migrated: boolean;
  /** Bumped on every applied change; a snapshot from before the bump is stale. */
  revision: number;
}

/**
 * Per-machine browser cache of daemon-owned row marks (rbowen row-marker).
 *
 * localStorage holds a per-device copy for instant render; HTTP snapshots and
 * `sessions.rowColor` socket events keep it current, so a mark set on one
 * device appears on every other open device live. The first snapshot after an
 * upgrade pushes any pre-sync localStorage marks to the daemon, turning the
 * old per-device marks into server marks.
 */
export class SessionRowColorsController {
  private readonly api: SessionRowColorsApi;
  private readonly storage: Pick<Storage, "getItem" | "setItem">;
  private readonly onChange: (machineId: string) => void;
  private readonly onBackgroundError: (operation: "refresh" | "set", machineId: string, error: unknown) => void;
  private readonly machines = new Map<string, MachineRowColorsState>();

  constructor(options: SessionRowColorsControllerOptions = {}) {
    this.api = options.api ?? defaultApi;
    this.storage = options.storage ?? (typeof localStorage === "undefined" ? inMemoryStorage : localStorage);
    this.onChange = options.onChange ?? (() => undefined);
    this.onBackgroundError = options.onBackgroundError ?? (() => undefined);
  }

  /** Marks for one machine; cached marks render instantly, before any snapshot. */
  rowColors(machineId: string): Record<string, string> {
    return { ...this.machine(machineId).colors };
  }

  /** Apply one live `sessions.rowColor` event from the socket. */
  applyEvent(machineId: string, event: SessionRowColorEvent): void {
    const state = this.machine(machineId);
    const next = event.color === null
      ? Object.fromEntries(Object.entries(state.colors).filter(([sessionId]) => sessionId !== event.sessionId))
      : { ...state.colors, [event.sessionId]: event.color };
    this.installColors(state, next);
    this.onChange(machineId);
  }

  /** Fetch the daemon snapshot and replace local state (stale responses dropped). */
  async refresh(machineId: string): Promise<void> {
    const state = this.machine(machineId);
    const revision = state.revision;
    try {
      const snapshot = await this.api.rowColors(machineId);
      if (state.revision !== revision) return; // a local change landed mid-flight
      await this.reconcileFirstSnapshot(machineId, state, snapshot.colors);
      this.onChange(machineId);
    } catch (error: unknown) {
      this.onBackgroundError("refresh", machineId, error);
    }
  }

  /** Optimistically apply a mark, persist it on the daemon, revert on failure. */
  async set(sessionId: string, color: string | undefined, machineId: string): Promise<void> {
    const state = this.machine(machineId);
    const previous = state.colors[sessionId];
    const next = color === undefined
      ? Object.fromEntries(Object.entries(state.colors).filter(([id]) => id !== sessionId))
      : { ...state.colors, [sessionId]: color };
    this.installColors(state, next);
    this.onChange(machineId);
    try {
      await this.api.setRowColor(sessionId, color ?? null, machineId);
    } catch (error: unknown) {
      const reverted = previous === undefined
        ? Object.fromEntries(Object.entries(state.colors).filter(([id]) => id !== sessionId))
        : { ...state.colors, [sessionId]: previous };
      this.installColors(state, reverted);
      this.onChange(machineId);
      this.onBackgroundError("set", machineId, error);
    }
  }

  private machine(machineId: string): MachineRowColorsState {
    let state = this.machines.get(machineId);
    if (state === undefined) {
      state = { machineId, colors: sessionRowColorsFromRaw(this.storage.getItem(rowColorsCacheKey(machineId))), migrated: false, revision: 0 };
      this.machines.set(machineId, state);
    }
    return state;
  }

  /**
   * One-time migration: when the daemon snapshot is empty but this device's
   * cache carries marks (pre-sync localStorage marks), push each one so the
   * existing per-device marks become server marks visible everywhere.
   */
  private async reconcileFirstSnapshot(machineId: string, state: MachineRowColorsState, serverColors: Record<string, string>): Promise<void> {
    const isFirstSnapshot = !state.migrated;
    state.migrated = true;
    const cachedMarks = Object.keys(state.colors);
    if (!isFirstSnapshot || cachedMarks.length === 0 || Object.keys(serverColors).length > 0) {
      this.installColors(state, serverColors);
      return;
    }
    const accepted: string[] = [];
    for (const sessionId of cachedMarks) {
      try {
        await this.api.setRowColor(sessionId, state.colors[sessionId] ?? null, machineId);
        accepted.push(sessionId);
      } catch (error: unknown) {
        this.onBackgroundError("set", machineId, error);
      }
    }
    this.installColors(state, Object.fromEntries(accepted.flatMap((sessionId) => {
      const color = state.colors[sessionId];
      return color === undefined ? [] : [[sessionId, color] as const];
    })));
  }

  private installColors(state: MachineRowColorsState, colors: Record<string, string>): void {
    state.revision += 1;
    const bounded = Object.fromEntries(Object.entries(colors).slice(0, SESSION_ROW_COLOR_LIMIT));
    state.colors = bounded;
    try {
      this.storage.setItem(rowColorsCacheKey(state.machineId), JSON.stringify(bounded));
    } catch {
      // Storage blocked or full: marks still apply for this page view.
    }
  }
}

const inMemoryStorage: Pick<Storage, "getItem" | "setItem"> = {
  getItem: () => null,
  setItem: () => undefined,
};
