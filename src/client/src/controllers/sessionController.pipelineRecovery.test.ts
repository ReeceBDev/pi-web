import { describe, expect, it } from "vitest";
import { initialAppState } from "../appState";
import type { AppState } from "../appState";
import type { PipelineRunEventStream } from "../pipelineRunEvents";
import { createMemoryStorage, loadCachedPipelineRuns, rememberCachedPipelineRun } from "../pipelineRunStore";
import { SessionController } from "./sessionController";
import { emptyTranscriptApi as defaultApi, FakeSocket, oldSession, workspace } from "./sessionController.testSupport";

/** Reload recovery for pipeline runs: the recovery seed (pipelineRunStore)
 * rebuilds the row, the from=0 event replay folds the run back. No pull
 * channel anywhere. */

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

class FakePipelineEventStream implements PipelineRunEventStream {
  constructor(private readonly onFrame: (data: string) => void) {}

  push(frame: unknown): void {
    this.onFrame(JSON.stringify(frame));
  }

  close(): void {
    // The controller stops reading on dispose; the fake holds no resources.
  }
}

let frameSeq = 0;

function frame(runId: string, payload: Record<string, unknown>): unknown {
  frameSeq += 1;
  return {
    seq: frameSeq,
    eventId: `evt-${String(frameSeq)}`,
    ts: "2026-11-25T00:00:00.000Z",
    aggregate: { type: "projectRun", id: runId },
    payload,
  };
}

function startedFrame(runId: string, to: string): unknown {
  return frame(runId, { projectRunId: runId, from: "", to, reasonCode: "WorkflowStarted", lifecycle: "started" });
}

function phaseFrame(runId: string, from: string, to: string): unknown {
  return frame(runId, { projectRunId: runId, from, to, reasonCode: "Advance", lifecycle: undefined });
}

function finishedFrame(runId: string, closeStatus: string): unknown {
  return frame(runId, { projectRunId: runId, from: "MODULE_DESIGN", to: "CLOSED", reasonCode: closeStatus, lifecycle: "finished" });
}

function cardFrame(runId: string, state: "open" | "consumed" | "expired", revision = 1): unknown {
  return frame(runId, {
    kind: "card",
    projectRunId: runId,
    questionId: "sketch-approval",
    revision,
    state,
    stage: "sketches",
    ...(state === "open" ? { artifactSha256: "664ef46000aabbcc0011223344556677889900aabbccddeeff0011223344559" } : {}),
  });
}

const CACHED_RECORD = {
  runId: "run-42",
  tempId: "creating:aabbccdd00112233aabbccdd00112233",
  cwd: "/repo",
  goal: "Build the flinger fix",
  machineId: "local",
  workspaceId: "workspace-1",
  projectId: "project-1",
  createdAt: "2026-11-25T18:00:00.000Z",
  lifecycle: "started" as const,
  phase: "",
};

function makeController(api: typeof defaultApi, initialState: AppState, storage: Storage): { controller: SessionController; streams: FakePipelineEventStream[]; state: AppState } {
  let state = initialState;
  const streams: FakePipelineEventStream[] = [];
  const controller = new SessionController(
    () => state,
    (patch) => { state = { ...state, ...patch }; },
    () => undefined,
    undefined,
    {
      api,
      socket: new FakeSocket(),
      pipelineRunStorage: storage,
      createPipelineEventStream: (onFrame) => {
        const stream = new FakePipelineEventStream(onFrame);
        streams.push(stream);
        return stream;
      },
    },
  );
  return { controller, streams, get state() { return state; } };
}

function texts(state: AppState): string[] {
  return state.messages.flatMap((line) => line.parts[0]?.type === "text" ? [line.parts[0].text] : []);
}

function cardPartOf(state: AppState): { type: "pipelineCard"; runId: string; phase: string; closeStatus?: string; card?: { questionId: string; revision: number } } {
  const line = state.messages.find((candidate) => candidate.parts[0]?.type === "pipelineCard");
  if (line === undefined) throw new Error("pipeline card line missing");
  const part = line.parts[0];
  if (part?.type !== "pipelineCard") throw new Error("pipeline card part missing");
  return part;
}

describe("SessionController pipeline reload recovery", () => {
  it("rebuilds the run row from the seed and folds the replay back — no pull anywhere", async () => {
    const storage = createMemoryStorage();
    rememberCachedPipelineRun(CACHED_RECORD, storage);
    const harness = makeController(defaultApi, { ...initialAppState(), selectedWorkspace: workspace, sessions: [] }, storage);

    harness.controller.recoverPipelineRuns();
    await flush();

    // One stream, opened for the replay: recovery rides the same push
    // channel as a live run.
    expect(harness.streams).toHaveLength(1);
    // The deep link (?session=creating:…) resolves to the rebuilt row.
    const recovered = harness.controller.preferredSession("/repo", [oldSession], CACHED_RECORD.tempId);
    expect(recovered?.id).toBe(CACHED_RECORD.tempId);
    expect(recovered?.cwd).toBe("/repo");

    await harness.controller.selectSession(recovered ?? oldSession);
    await flush();
    expect(harness.state.selectedSession?.id).toBe(CACHED_RECORD.tempId);
    // Seeded lines are exactly what the live page had before any frame.
    expect(texts(harness.state)).toEqual(["Build the flinger fix", "Pipeline run started · run-42 · decision cards post here"]);

    // The replay folds phase and card back onto the row.
    const stream = harness.streams[0];
    if (stream === undefined) throw new Error("pipeline event stream missing");
    stream.push(startedFrame("run-42", "INTAKE"));
    stream.push(cardFrame("run-42", "open"));
    expect(texts(harness.state)).toContain("Pipeline phase · INTAKE");
    expect(cardPartOf(harness.state).phase).toBe("INTAKE");
    expect(cardPartOf(harness.state).card?.questionId).toBe("sketch-approval");
  });

  it("a recovered row never launches a second run — sends stay local", async () => {
    const storage = createMemoryStorage();
    rememberCachedPipelineRun(CACHED_RECORD, storage);
    let launched = 0;
    const api: typeof defaultApi = {
      ...defaultApi,
      pipelineRun: () => { launched += 1; return Promise.resolve({ ok: true, projectRunId: "run-x" }); },
    };
    const harness = makeController(api, { ...initialAppState(), selectedWorkspace: workspace, sessions: [] }, storage);

    harness.controller.recoverPipelineRuns();
    await harness.controller.selectSession(harness.controller.preferredSession("/repo", [], CACHED_RECORD.tempId) ?? oldSession);
    await harness.controller.send("another goal entirely");
    await flush();

    expect(launched).toBe(0);
    expect(texts(harness.state)).toContain("This chat drives the pipeline run · decide on the run's cards");
  });

  it("keeps a recovered run driving: approve answers the replayed card", async () => {
    const storage = createMemoryStorage();
    rememberCachedPipelineRun(CACHED_RECORD, storage);
    const decisions: [string, string][] = [];
    const api: typeof defaultApi = {
      ...defaultApi,
      pipelineRunDecision: (runId, decision) => {
        decisions.push([runId, decision]);
        return Promise.resolve({ ok: true, receipt: { accepted: true, decision, decisionId: "dec-approve-1-x" } });
      },
    };
    const harness = makeController(api, { ...initialAppState(), selectedWorkspace: workspace, sessions: [] }, storage);

    harness.controller.recoverPipelineRuns();
    await harness.controller.selectSession(harness.controller.preferredSession("/repo", [], CACHED_RECORD.tempId) ?? oldSession);
    const stream = harness.streams[0];
    if (stream === undefined) throw new Error("pipeline event stream missing");
    stream.push(startedFrame("run-42", "INTAKE"));
    stream.push(cardFrame("run-42", "open"));

    await harness.controller.submitPipelineDecision("approve");
    await flush();

    expect(decisions).toEqual([["run-42", "approve"]]);
    const lastNote = harness.state.messages.at(-1)?.parts[0];
    expect(lastNote?.type === "text" && lastNote.text).toBe("Pipeline decision accepted · approve · dec-approve-1-x");
  });

  it("folds a full replay exactly once — re-delivered frames never duplicate lines", async () => {
    const storage = createMemoryStorage();
    rememberCachedPipelineRun(CACHED_RECORD, storage);
    const harness = makeController(defaultApi, { ...initialAppState(), selectedWorkspace: workspace, sessions: [] }, storage);

    harness.controller.recoverPipelineRuns();
    await harness.controller.selectSession(harness.controller.preferredSession("/repo", [], CACHED_RECORD.tempId) ?? oldSession);
    const stream = harness.streams[0];
    if (stream === undefined) throw new Error("pipeline event stream missing");

    // One full history, delivered twice (from=0 replay, then a reconnect
    // replaying the same events): the fold must converge, not duplicate.
    const replay = [
      startedFrame("run-42", "INTAKE"),
      phaseFrame("run-42", "INTAKE", "MODULE_DESIGN"),
      cardFrame("run-42", "open"),
      cardFrame("run-42", "consumed"),
      finishedFrame("run-42", "COMPLETED"),
    ];
    for (const replayFrame of replay) stream.push(replayFrame);
    for (const replayFrame of replay) stream.push(replayFrame);

    expect(texts(harness.state)).toEqual([
      "Build the flinger fix",
      "Pipeline run started · run-42 · decision cards post here",
      "Pipeline phase · INTAKE",
      "Pipeline phase · MODULE_DESIGN",
      "Pipeline run closed · COMPLETED",
    ]);
    expect(cardPartOf(harness.state).closeStatus).toBe("COMPLETED");
    expect(cardPartOf(harness.state).phase).toBe("MODULE_DESIGN");
  });

  it("drops a finished run from the seed so the next reload does not resurrect it", () => {
    const storage = createMemoryStorage();
    rememberCachedPipelineRun(CACHED_RECORD, storage);
    const harness = makeController(defaultApi, { ...initialAppState(), selectedWorkspace: workspace, sessions: [] }, storage);

    harness.controller.recoverPipelineRuns();
    const stream = harness.streams[0];
    if (stream === undefined) throw new Error("pipeline event stream missing");
    stream.push(finishedFrame("run-42", "COMPLETED"));
    expect(loadCachedPipelineRuns(storage)).toEqual([]);

    // The closed row itself stays for this page's lifetime (as before), but
    // the NEXT page load — a fresh controller over the same storage — has
    // nothing to rebuild.
    const nextLoad = makeController(defaultApi, { ...initialAppState(), selectedWorkspace: workspace, sessions: [] }, storage);
    nextLoad.controller.recoverPipelineRuns();
    expect(nextLoad.streams).toHaveLength(0);
    expect(nextLoad.controller.preferredSession("/repo", [], CACHED_RECORD.tempId)).toBeUndefined();
  });

  it("updates the seed's phase as frames land, so a mid-run reload recovers the true phase", () => {
    const storage = createMemoryStorage();
    rememberCachedPipelineRun(CACHED_RECORD, storage);
    const harness = makeController(defaultApi, { ...initialAppState(), selectedWorkspace: workspace, sessions: [] }, storage);

    harness.controller.recoverPipelineRuns();
    const stream = harness.streams[0];
    if (stream === undefined) throw new Error("pipeline event stream missing");
    stream.push(startedFrame("run-42", "INTAKE"));
    stream.push(phaseFrame("run-42", "INTAKE", "MODULE_DESIGN"));

    expect(loadCachedPipelineRuns(storage)[0]?.phase).toBe("MODULE_DESIGN");
  });

  it("discarding the recovered row forgets the seed", async () => {
    const storage = createMemoryStorage();
    rememberCachedPipelineRun(CACHED_RECORD, storage);
    const harness = makeController(defaultApi, { ...initialAppState(), selectedWorkspace: workspace, sessions: [] }, storage);

    harness.controller.recoverPipelineRuns();
    const recovered = harness.controller.preferredSession("/repo", [], CACHED_RECORD.tempId);
    if (recovered === undefined) throw new Error("recovered row missing");
    await harness.controller.deleteCachedNewSession(recovered);

    expect(loadCachedPipelineRuns(storage)).toEqual([]);
    expect(harness.controller.preferredSession("/repo", [], CACHED_RECORD.tempId)).toBeUndefined();
  });

  it("grafts recovered rows onto a fetched workspace listing", () => {
    const storage = createMemoryStorage();
    rememberCachedPipelineRun(CACHED_RECORD, storage);
    const harness = makeController(defaultApi, { ...initialAppState(), selectedWorkspace: workspace, sessions: [] }, storage);

    harness.controller.recoverPipelineRuns();

    const merged = harness.controller.sessionsWithRecoveredPipelineRuns([oldSession], "/repo", "local");
    expect(merged.map((session) => session.id)).toEqual([CACHED_RECORD.tempId, "old-session"]);
    // Another workspace, another machine, or an already-listed row: no graft.
    expect(harness.controller.sessionsWithRecoveredPipelineRuns([oldSession], "/other", "local")).toEqual([oldSession]);
    expect(harness.controller.sessionsWithRecoveredPipelineRuns([oldSession], "/repo", "remote-1")).toEqual([oldSession]);
    expect(harness.controller.sessionsWithRecoveredPipelineRuns([oldSession, { ...oldSession, id: CACHED_RECORD.tempId }], "/repo", "local").map((session) => session.id)).toEqual(["old-session", CACHED_RECORD.tempId]);
  });

  it("the live launch path writes the seed the recovery reads", async () => {
    const storage = createMemoryStorage();
    const api: typeof defaultApi = {
      ...defaultApi,
      pipelineRun: (repoPath, goal) => {
        expect(repoPath).toBe("/repo");
        expect(goal).toBe("Build the flinger fix");
        return Promise.resolve({ ok: true, projectRunId: "run-42" });
      },
    };
    const harness = makeController(api, { ...initialAppState(), selectedWorkspace: workspace, sessions: [] }, storage);

    await harness.controller.startSession({ pipeline: true });
    await harness.controller.send("Build the flinger fix");
    await flush();

    const cached = loadCachedPipelineRuns(storage);
    expect(cached).toHaveLength(1);
    expect(cached[0]?.runId).toBe("run-42");
    expect(cached[0]?.goal).toBe("Build the flinger fix");
    expect(cached[0]?.cwd).toBe("/repo");
    expect(cached[0]?.workspaceId).toBe("workspace-1");
    expect(cached[0]?.projectId).toBe("project-1");
    expect(cached[0]?.tempId).toBe(harness.state.selectedSession?.id);
  });
});
