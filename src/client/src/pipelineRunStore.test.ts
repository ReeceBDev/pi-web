import { describe, expect, it } from "vitest";
import { createMemoryStorage, forgetCachedPipelineRun, loadCachedPipelineRuns, rememberCachedPipelineRun, type CachedPipelineRun } from "./pipelineRunStore";

function record(overrides: Partial<CachedPipelineRun> = {}): CachedPipelineRun {
  return {
    runId: "run-42",
    tempId: "creating:aabbccdd00112233aabbccdd00112233",
    cwd: "/repo",
    goal: "Build the flinger fix",
    machineId: "local",
    workspaceId: "workspace-1",
    projectId: "project-1",
    createdAt: "2026-11-25T18:00:00.000Z",
    lifecycle: "started",
    phase: "",
    ...overrides,
  };
}

describe("pipeline run recovery store", () => {
  it("round-trips a record through storage", () => {
    const storage = createMemoryStorage();

    rememberCachedPipelineRun(record(), storage);

    expect(loadCachedPipelineRuns(storage)).toEqual([record()]);
  });

  it("upserts by runId, newest first", () => {
    const storage = createMemoryStorage();
    rememberCachedPipelineRun(record(), storage);

    rememberCachedPipelineRun(record({ phase: "MODULE_DESIGN" }), storage);
    rememberCachedPipelineRun(record({ runId: "run-7" }), storage);

    const cached = loadCachedPipelineRuns(storage);
    expect(cached.map((candidate) => candidate.runId)).toEqual(["run-7", "run-42"]);
    expect(cached[1]?.phase).toBe("MODULE_DESIGN");
  });

  it("forgets by runId and empties the key", () => {
    const storage = createMemoryStorage();
    rememberCachedPipelineRun(record(), storage);

    forgetCachedPipelineRun("run-42", storage);

    expect(loadCachedPipelineRuns(storage)).toEqual([]);
    expect(storage.getItem("pi-web:pipeline-runs:v1")).toBeNull();
  });

  it("caps the seed at 50 records, dropping the oldest", () => {
    const storage = createMemoryStorage();
    for (let index = 0; index < 55; index += 1) rememberCachedPipelineRun(record({ runId: `run-${String(index)}` }), storage);

    const cached = loadCachedPipelineRuns(storage);
    expect(cached).toHaveLength(50);
    expect(cached[0]?.runId).toBe("run-54");
    expect(cached.some((candidate) => candidate.runId === "run-0")).toBe(false);
  });

  it("skips malformed entries instead of guessing them into shape", () => {
    const storage = createMemoryStorage();
    storage.setItem("pi-web:pipeline-runs:v1", JSON.stringify([
      "not-a-record",
      { runId: "run-1" },
      record({ tempId: "not-a-creating-id" }),
      { ...record(), lifecycle: "someday" },
      record(),
    ]));

    expect(loadCachedPipelineRuns(storage)).toEqual([record()]);
  });

  it("reads through an empty or corrupt key as no records", () => {
    const storage = createMemoryStorage();
    expect(loadCachedPipelineRuns(storage)).toEqual([]);

    storage.setItem("pi-web:pipeline-runs:v1", "{not json");
    expect(loadCachedPipelineRuns(storage)).toEqual([]);

    storage.setItem("pi-web:pipeline-runs:v1", JSON.stringify({ not: "an array" }));
    expect(loadCachedPipelineRuns(storage)).toEqual([]);
  });
});
