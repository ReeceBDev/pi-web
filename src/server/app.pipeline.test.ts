import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appTestContext, registerAppTestHooks } from "./app.testSupport.js";
import { ChildPipelineCommandClient, ChildPipelineRunClient, gitEnvWithoutRepoOverrides } from "./machines/pipelineRoutes.js";

registerAppTestHooks();

/** The origin every test workspace carries: the route resolves it via
 * `git remote get-url origin` and the spawned CLI must receive it verbatim. */
const TEST_REPO_ORIGIN = "https://github.com/ReeceBDev/agentic-framework-2.git";

/** Run a git command against a workspace with repo-override env vars
 * stripped (pre-commit hooks leak GIT_DIR into the test process). */
function gitIn(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: gitEnvWithoutRepoOverrides() }).trim();
}

/** Turn dir into a real git clone-able workspace with the test origin (the
 * route reads the origin from the repo; an empty dir no longer launches). */
function makeGitWorkspace(dir: string, origin = TEST_REPO_ORIGIN): void {
  execFileSync("git", ["init", "--quiet", dir], { env: gitEnvWithoutRepoOverrides() });
  if (origin !== "") gitIn(dir, ["remote", "add", "origin", origin]);
}

/** Stub start-run CLI: records argv + goal-file content, then succeeds or
 * fails depending on STUB_MODE (the child inherits this process's env). */
async function writeStubScript(dir: string): Promise<string> {
  const stub = join(dir, "start-run-stub.mjs");
  await writeFile(stub, [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "const argvFile = process.env.STUB_ARGV_OUT;",
    "const argv = process.argv.slice(2);",
    "const goalFileIndex = argv.indexOf('--goal-file');",
    "const goal = goalFileIndex >= 0 ? readFileSync(argv[goalFileIndex + 1], 'utf8') : '';",
    "writeFileSync(argvFile, JSON.stringify({ argv, goal }));",
    "if (process.env.STUB_MODE === 'fail') {",
    "  console.log(JSON.stringify({ ok: false, reason: 'temporal_unreachable', detail: 'connect ECONNREFUSED 127.0.0.1:7233' }));",
    "  process.exit(1);",
    "}",
    "console.log('loading workflows');",
    "console.log(JSON.stringify({ ok: true, projectRunId: 'run-123' }));",
  ].join("\n"), "utf8");
  return stub;
}

/** Type-guard form of the stub argv read (lint: no type assertions). */
function isStubOutput(value: unknown): value is { argv: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value) && "argv" in value;
}

function stubArgv(recorded: unknown): string[] {
  if (!isStubOutput(recorded)) throw new Error("stub output is not an object with argv");
  const raw = recorded.argv;
  if (!Array.isArray(raw)) throw new Error("stub argv is not an array");
  const argv: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") throw new Error("stub argv has a non-string entry");
    argv.push(entry);
  }
  return argv;
}

describe("buildApp pipeline run route", () => {
  let workDir: string;
  let stubPath: string;
  let stubMode: string | undefined;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "pi-web-pipeline-route-test-"));
    makeGitWorkspace(workDir);
    stubPath = await writeStubScript(workDir);
    stubMode = process.env["STUB_MODE"];
    process.env["STUB_ARGV_OUT"] = join(workDir, "argv.json");
  });

  afterEach(async () => {
    process.env["STUB_MODE"] = stubMode;
    await rm(workDir, { recursive: true, force: true });
  });

  it("spawns the start-run CLI and returns the run ack", async () => {
    appTestContext.pipelineRunner = new ChildPipelineRunClient({ scriptPath: stubPath });

    const response = await appTestContext.app.inject({
      method: "POST",
      url: "/api/pipeline-runs",
      payload: { repoPath: workDir, goal: "Ship the flinger fix", sketches: [join(workDir, "sketch.png")] },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, projectRunId: "run-123" });
    const argvOut = process.env["STUB_ARGV_OUT"];
    if (argvOut === undefined) throw new Error("stub argv output path not configured");
    const recorded: unknown = JSON.parse(await readFile(argvOut, "utf8"));
    // The contract passes through whatever git resolves the origin to (this
    // box's global config may rewrite https://github.com/ to its ssh form).
    const resolvedOrigin = gitIn(workDir, ["remote", "get-url", "origin"]);
    expect(resolvedOrigin).not.toBe("");
    expect(recorded).toMatchObject({
      argv: ["--request-id", expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/), "--origin", resolvedOrigin, "--goal-file", expect.stringMatching(/goal\.txt$/), "--sketch", join(workDir, "sketch.png"), "--actor", "rbowen"],
      goal: "Ship the flinger fix",
    });
  });

  it("rejects a workspace with no git origin without spawning the CLI", async () => {
    const noOrigin = await mkdtemp(join(tmpdir(), "pi-web-pipeline-no-origin-"));
    makeGitWorkspace(noOrigin, "");
    let spawnCount = 0;
    appTestContext.pipelineRunner = { run: () => { spawnCount += 1; return Promise.resolve({ ok: true, projectRunId: "run-x" }); } };

    const response = await appTestContext.app.inject({
      method: "POST",
      url: "/api/pipeline-runs",
      payload: { repoPath: noOrigin, goal: "Ship it" },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ ok: false, reason: "no_git_origin" });
    expect(spawnCount).toBe(0);
    await rm(noOrigin, { recursive: true, force: true });
  });

  it("rejects an origin that resolves to a local path without spawning the CLI", async () => {
    const localOrigin = await mkdtemp(join(tmpdir(), "pi-web-pipeline-local-origin-"));
    makeGitWorkspace(localOrigin, "/tmp/some/local/repo");
    let spawnCount = 0;
    appTestContext.pipelineRunner = { run: () => { spawnCount += 1; return Promise.resolve({ ok: true, projectRunId: "run-x" }); } };

    const response = await appTestContext.app.inject({
      method: "POST",
      url: "/api/pipeline-runs",
      payload: { repoPath: localOrigin, goal: "Ship it" },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ ok: false, reason: "origin_invalid" });
    expect(spawnCount).toBe(0);
    await rm(localOrigin, { recursive: true, force: true });
  });

  it("always sends --request-id as a lowercase UUID (release CLI contract)", async () => {
    appTestContext.pipelineRunner = new ChildPipelineRunClient({ scriptPath: stubPath });

    const response = await appTestContext.app.inject({
      method: "POST",
      url: "/api/pipeline-runs",
      payload: { repoPath: workDir, goal: "Ship the flinger fix" },
    });

    expect(response.statusCode).toBe(200);
    const argvOut = process.env["STUB_ARGV_OUT"];
    if (argvOut === undefined) throw new Error("stub argv output path not configured");
    const recorded: unknown = JSON.parse(await readFile(argvOut, "utf8"));
    const argv = stubArgv(recorded);
    const flagIndex = argv.indexOf("--request-id");
    expect(flagIndex).toBeGreaterThanOrEqual(0);
    expect(argv[flagIndex + 1]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it("threads a caller-supplied lowercase-UUID requestId through to the CLI", async () => {
    appTestContext.pipelineRunner = new ChildPipelineRunClient({ scriptPath: stubPath });
    const requestId = "0123abcd-0000-4000-8000-c0ffee000000";

    const response = await appTestContext.app.inject({
      method: "POST",
      url: "/api/pipeline-runs",
      payload: { requestId, repoPath: workDir, goal: "Ship the flinger fix" },
    });

    expect(response.statusCode).toBe(200);
    const argvOut = process.env["STUB_ARGV_OUT"];
    if (argvOut === undefined) throw new Error("stub argv output path not configured");
    const recorded: unknown = JSON.parse(await readFile(argvOut, "utf8"));
    const argv = stubArgv(recorded);
    expect(argv[argv.indexOf("--request-id") + 1]).toBe(requestId);
  });

  it("drops a malformed caller requestId and generates a valid one instead", async () => {
    appTestContext.pipelineRunner = new ChildPipelineRunClient({ scriptPath: stubPath });

    const response = await appTestContext.app.inject({
      method: "POST",
      url: "/api/pipeline-runs",
      payload: { requestId: "NOT-A-UUID", repoPath: workDir, goal: "Ship the flinger fix" },
    });

    expect(response.statusCode).toBe(200);
    const argvOut = process.env["STUB_ARGV_OUT"];
    if (argvOut === undefined) throw new Error("stub argv output path not configured");
    const recorded: unknown = JSON.parse(await readFile(argvOut, "utf8"));
    const argv = stubArgv(recorded);
    expect(argv[argv.indexOf("--request-id") + 1]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it("extracts existing server-side paths from the goal text as sketch context", async () => {
    appTestContext.pipelineRunner = new ChildPipelineRunClient({ scriptPath: stubPath });
    const existing = join(workDir, "notes.md");
    await writeFile(existing, "design notes");

    const response = await appTestContext.app.inject({
      method: "POST",
      url: "/api/pipeline-runs",
      payload: { repoPath: workDir, goal: `Use ${existing} and /definitely/missing.md as context` },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, projectRunId: "run-123" });
    const argvOut = process.env["STUB_ARGV_OUT"];
    if (argvOut === undefined) throw new Error("stub argv output path not configured");
    const raw = await readFile(argvOut, "utf8");
    expect(raw).toContain(`"--sketch","${existing}"`);
    expect(raw).toContain(`Use ${existing} and /definitely/missing.md as context`);
    expect(raw).not.toContain("/definitely/missing.md\"");
  });

  it("passes a CLI failure JSON through as ok:false", async () => {
    process.env["STUB_MODE"] = "fail";
    appTestContext.pipelineRunner = new ChildPipelineRunClient({ scriptPath: stubPath });

    const response = await appTestContext.app.inject({
      method: "POST",
      url: "/api/pipeline-runs",
      payload: { repoPath: workDir, goal: "Ship the flinger fix" },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: false, reason: "temporal_unreachable", detail: "connect ECONNREFUSED 127.0.0.1:7233" });
  });

  it("rejects a relative repoPath without spawning the CLI", async () => {
    let spawnCount = 0;
    appTestContext.pipelineRunner = { run: () => { spawnCount += 1; return Promise.resolve({ ok: true, projectRunId: "run-x" }); } };

    const response = await appTestContext.app.inject({
      method: "POST",
      url: "/api/pipeline-runs",
      payload: { repoPath: "relative/path", goal: "Ship it" },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ ok: false, reason: "invalid_input" });
    expect(spawnCount).toBe(0);
  });

  it("rejects a repoPath that does not exist", async () => {
    appTestContext.pipelineRunner = { run: () => Promise.resolve({ ok: true, projectRunId: "run-x" }) };

    const response = await appTestContext.app.inject({
      method: "POST",
      url: "/api/pipeline-runs",
      payload: { repoPath: "/definitely/not/a/repo", goal: "Ship it" },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ ok: false, reason: "invalid_input" });
  });

  it("rejects an empty goal", async () => {
    appTestContext.pipelineRunner = { run: () => Promise.resolve({ ok: true, projectRunId: "run-x" }) };

    const response = await appTestContext.app.inject({
      method: "POST",
      url: "/api/pipeline-runs",
      payload: { repoPath: workDir, goal: "   " },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ ok: false, reason: "invalid_input" });
  });

  it("resolves the CLI script from PI_WEB_PIPELINE_START_RUN", async () => {
    const previous = process.env["PI_WEB_PIPELINE_START_RUN"];
    process.env["PI_WEB_PIPELINE_START_RUN"] = stubPath;
    try {
      const client = new ChildPipelineRunClient();
      const result = await client.run({ repoOrigin: TEST_REPO_ORIGIN, goal: "env override" });
      expect(result).toEqual({ ok: true, projectRunId: "run-123" });
    } finally {
      if (previous === undefined) delete process.env["PI_WEB_PIPELINE_START_RUN"];
      else process.env["PI_WEB_PIPELINE_START_RUN"] = previous;
    }
  });
});

/** Stub status CLI: emits noise, then one JSON line depending on STUB_MODE. */
async function writeStatusStub(dir: string): Promise<string> {
  const stub = join(dir, "run-status-stub.mjs");
  await writeFile(stub, [
    "const run = process.argv[process.argv.indexOf('--run') + 1];",
    "console.log('querying temporal');",
    "if (process.env.STUB_MODE === 'no-card') {",
    "  console.log(JSON.stringify({ ok: true, runId: run, phase: 'MODULE_DESIGN', status: 'active', card: null }));",
    "} else if (process.env.STUB_MODE === 'closed') {",
    "  console.log(JSON.stringify({ ok: true, runId: run, phase: 'CLOSED', closeStatus: 'COMPLETED' }));",
    "} else if (process.env.STUB_MODE === 'fail') {",
    "  console.log(JSON.stringify({ ok: false, reason: 'RUN_STATUS_FAILED', detail: 'temporal unavailable' }));",
    "  process.exit(1);",
    "} else {",
    "  console.log(JSON.stringify({ ok: true, runId: run, executionRunId: '01a209e1-7a9e-7dbf-ac47-bc771c091a27', phase: 'AWAITING_SKETCH_APPROVAL', status: 'blocked', card: { questionId: 'sketch-approval', revision: 1, stage: 'sketches', targetExecutionId: '01a209e1-7a9e-7dbf-ac47-bc771c091a27', artifactSha256: '68c88b405677656b530ce25103bdb0f8dcb5745d99caff752878a2fa2a8b5985' } }));",
    "}",
  ].join("\n"), "utf8");
  return stub;
}

/** Stub decide CLI: records argv, emits a receipt or failure JSON line. */
async function writeDecideStub(dir: string): Promise<string> {
  const stub = join(dir, "approve-run-stub.mjs");
  await writeFile(stub, [
    "import { writeFileSync } from 'node:fs';",
    "writeFileSync(process.env.STUB_ARGV_OUT, JSON.stringify(process.argv.slice(2)));",
    "if (process.env.STUB_MODE === 'no-card') {",
    "  console.log(JSON.stringify({ ok: false, reason: 'no-open-card', phase: 'MODULE_DESIGN', detail: '' }));",
    "  process.exit(1);",
    "}",
    "console.log(JSON.stringify({ ok: true, receipt: { accepted: true, decisionId: 'dec-approve-1-x', decision: 'approve', revision: 1 } }));",
  ].join("\n"), "utf8");
  return stub;
}

describe("buildApp pipeline status/decision routes", () => {
  let workDir: string;
  let statusStub: string;
  let decideStub: string;
  let stubMode: string | undefined;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "pi-web-pipeline-command-test-"));
    statusStub = await writeStatusStub(workDir);
    decideStub = await writeDecideStub(workDir);
    stubMode = process.env["STUB_MODE"];
    process.env["STUB_ARGV_OUT"] = join(workDir, "argv.json");
  });

  afterEach(async () => {
    process.env["STUB_MODE"] = stubMode;
    await rm(workDir, { recursive: true, force: true });
  });

  function stubCommands(): void {
    appTestContext.pipelineCommands = new ChildPipelineCommandClient({ statusScript: statusStub, decideScript: decideStub });
  }

  it("GET status returns the CLI's last JSON line", async () => {
    stubCommands();
    const response = await appTestContext.app.inject({ method: "GET", url: "/api/pipeline-runs/run-42/status" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ok: true, view: { runId: "run-42", phase: "AWAITING_SKETCH_APPROVAL" } });
  });

  it("GET status maps a CLI failure JSON to ok:false", async () => {
    process.env["STUB_MODE"] = "fail";
    stubCommands();
    const response = await appTestContext.app.inject({ method: "GET", url: "/api/pipeline-runs/run-42/status" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: false, reason: "RUN_STATUS_FAILED", detail: "temporal unavailable" });
  });

  it("GET status rejects an invalid runId without spawning", async () => {
    let spawned = 0;
    appTestContext.pipelineCommands = { status: () => { spawned += 1; return Promise.resolve({ ok: true, view: {} }); }, decide: () => Promise.resolve({ ok: true, receipt: {} }) };
    const response = await appTestContext.app.inject({ method: "GET", url: "/api/pipeline-runs/bad%2Fid/status" });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ ok: false, reason: "invalid_input" });
    expect(spawned).toBe(0);
  });

  it("POST decision submits approve with the default actor", async () => {
    stubCommands();
    const response = await appTestContext.app.inject({ method: "POST", url: "/api/pipeline-runs/run-42/decision", payload: { decision: "approve" } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ok: true, receipt: { accepted: true, decision: "approve" } });
    const argvOut = process.env["STUB_ARGV_OUT"];
    if (argvOut === undefined) throw new Error("stub argv output path not configured");
    expect(JSON.parse(await readFile(argvOut, "utf8"))).toEqual(["--run", "run-42", "--decision", "approve", "--actor", "rbowen", "--card", JSON.stringify({ rootExecutionId: "01a209e1-7a9e-7dbf-ac47-bc771c091a27", targetExecutionId: "01a209e1-7a9e-7dbf-ac47-bc771c091a27", stage: "sketches", questionId: "sketch-approval", revision: 1, artifactSha256: "68c88b405677656b530ce25103bdb0f8dcb5745d99caff752878a2fa2a8b5985" })]);
  });

  it("POST decision maps no-open-card to a typed failure", async () => {
    process.env["STUB_MODE"] = "no-card";
    stubCommands();
    const response = await appTestContext.app.inject({ method: "POST", url: "/api/pipeline-runs/run-42/decision", payload: { decision: "revise", actor: "rbowen-delegated" } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: false, reason: "review_required", detail: "no open decision card to review on this run" });
  });

  it("POST decision rejects an invalid body without spawning", async () => {
    let spawned = 0;
    appTestContext.pipelineCommands = { status: () => Promise.resolve({ ok: true, view: {} }), decide: () => { spawned += 1; return Promise.resolve({ ok: true, receipt: {} }); } };
    const response = await appTestContext.app.inject({ method: "POST", url: "/api/pipeline-runs/run-42/decision", payload: { decision: "maybe" } });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ ok: false, reason: "invalid_input" });
    expect(spawned).toBe(0);
  });

  it("resolves the CLI scripts from PI_WEB_PIPELINE_STATUS and PI_WEB_PIPELINE_DECIDE", async () => {
    const previousStatus = process.env["PI_WEB_PIPELINE_STATUS"];
    const previousDecide = process.env["PI_WEB_PIPELINE_DECIDE"];
    process.env["PI_WEB_PIPELINE_STATUS"] = statusStub;
    process.env["PI_WEB_PIPELINE_DECIDE"] = decideStub;
    try {
      const client = new ChildPipelineCommandClient();
      await expect(client.status("run-9")).resolves.toMatchObject({ ok: true, view: { runId: "run-9", phase: "AWAITING_SKETCH_APPROVAL" } });
      await expect(client.decide("run-9", "approve", "rbowen")).resolves.toMatchObject({ ok: true, receipt: { accepted: true } });
    } finally {
      if (previousStatus === undefined) delete process.env["PI_WEB_PIPELINE_STATUS"];
      else process.env["PI_WEB_PIPELINE_STATUS"] = previousStatus;
      if (previousDecide === undefined) delete process.env["PI_WEB_PIPELINE_DECIDE"];
      else process.env["PI_WEB_PIPELINE_DECIDE"] = previousDecide;
    }
  });
});
