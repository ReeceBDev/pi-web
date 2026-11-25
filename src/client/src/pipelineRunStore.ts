/** localStorage persistence for launched pipeline runs — the reload-recovery
 * seed. A pipeline row exists client-side only (no backend session to list
 * it), so without this record a page reload would orphan the run: the row is
 * gone and the run keeps moving with nobody watching. The record is only a
 * seed: recovery rebuilds the row, and the run-event stream replay (from=0)
 * folds every phase and card back from the pipeline's own events — never from
 * this cache. Records hold live runs only: the finished frame forgets the
 * record, so closed runs drop out on their own. */

export interface CachedPipelineRun {
  /** The pipeline's projectRunId — the event-stream aggregate id. */
  runId: string;
  /** The client-side chat row id (`creating:<token>`). */
  tempId: string;
  cwd: string;
  /** The goal text that launched the run (the row's first user line). */
  goal: string;
  machineId: string;
  workspaceId: string;
  projectId: string;
  createdAt: string;
  lifecycle: "started" | "finished";
  phase: string;
}

const storageKey = "pi-web:pipeline-runs:v1";
const maxRecords = 50;

let memoryStorage: Storage | undefined;

function browserStorage(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    // localStorage blocked (privacy settings) throws on access: keep the
    // recovery seed alive in memory for this page view. In-memory only —
    // lost on reload; the real fix is the user unblocking storage.
    return (memoryStorage ??= createMemoryStorage());
  }
}

export function createMemoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length(): number {
      return values.size;
    },
    clear(): void {
      values.clear();
    },
    getItem(key: string): string | null {
      return values.get(key) ?? null;
    },
    key(index: number): string | null {
      return Array.from(values.keys())[index] ?? null;
    },
    removeItem(key: string): void {
      values.delete(key);
    },
    setItem(key: string, value: string): void {
      values.set(key, value);
    },
  };
}

export function loadCachedPipelineRuns(storage: Storage | undefined = browserStorage()): CachedPipelineRun[] {
  try {
    const raw = storage?.getItem(storageKey);
    if (raw === undefined || raw === null || raw === "") return [];
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value.flatMap((candidate) => parseCachedPipelineRun(candidate));
  } catch {
    return [];
  }
}

/** Upsert by runId, newest first, capped so the seed can never grow without
 * bound across runs. */
export function rememberCachedPipelineRun(record: CachedPipelineRun, storage: Storage | undefined = browserStorage()): void {
  const records = loadCachedPipelineRuns(storage).filter((candidate) => candidate.runId !== record.runId);
  saveCachedPipelineRuns([record, ...records].slice(0, maxRecords), storage);
}

export function forgetCachedPipelineRun(runId: string, storage: Storage | undefined = browserStorage()): void {
  const records = loadCachedPipelineRuns(storage).filter((candidate) => candidate.runId !== runId);
  saveCachedPipelineRuns(records, storage);
}

function saveCachedPipelineRuns(records: CachedPipelineRun[], storage: Storage | undefined): void {
  try {
    if (records.length === 0) storage?.removeItem(storageKey);
    else storage?.setItem(storageKey, JSON.stringify(records));
  } catch {
    // Ignore localStorage quota/privacy errors.
  }
}

/** One valid record, or nothing: a malformed entry is skipped, never guessed
 * into shape. */
function parseCachedPipelineRun(value: unknown): CachedPipelineRun[] {
  if (!isRecord(value)) return [];
  const runId = stringField(value, "runId");
  const tempId = stringField(value, "tempId");
  const cwd = stringField(value, "cwd");
  const goal = stringField(value, "goal");
  const machineId = stringField(value, "machineId");
  const workspaceId = stringField(value, "workspaceId");
  const projectId = stringField(value, "projectId");
  const createdAt = stringField(value, "createdAt");
  const phase = stringField(value, "phase");
  const lifecycle = value["lifecycle"];
  if (runId === undefined || runId === "" || tempId === undefined || !tempId.startsWith("creating:") || cwd === undefined || goal === undefined || machineId === undefined || workspaceId === undefined || projectId === undefined || createdAt === undefined || phase === undefined) return [];
  if (lifecycle !== "started" && lifecycle !== "finished") return [];
  return [{ runId, tempId, cwd, goal, machineId, workspaceId, projectId, createdAt, lifecycle, phase }];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}
