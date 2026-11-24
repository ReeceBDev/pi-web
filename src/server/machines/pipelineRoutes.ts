import type { ChildProcess } from "node:child_process";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { FastifyInstance } from "fastify";

/**
 * Machine-local route for launching an owner-approved pipeline run ("+ New
 * Work" first send). The browser talks to this web/API process only; the
 * handler spawns the pipeline start-run CLI — the same local trust domain as
 * the unit supervisor — so the browser never needs a route to the pipeline
 * CLI, Temporal, or the artifact store.
 *
 * Repos are identified by their GIT ORIGIN, never by a host path: the run may
 * execute inside the containerised pipeline stack, which clones from the
 * origin and holds no host paths (architecture law: the wire carries what a
 * container can consume). The browser still speaks workspaces — the POST body
 * keeps {repoPath, goal, sketches?} — and this server resolves the picked
 * workspace's `git remote get-url origin` before spawning, failing typed when
 * the workspace has no clonable origin.
 *
 * Wire contract (pipeline/docs/ALIGNMENT-CONTRACT.md, "The wire"; the pinned
 * release start-run CLI requires the submission id):
 * node <script> --request-id <lowercase-uuid> --origin <git origin URL> --goal-file <tmpfile> [--sketch <abs path>]... --actor rbowen
 * stdout's last line is one JSON object: {ok:true, projectRunId} (exit 0) or
 * {ok:false, reason, detail} (exit nonzero).
 */

export const DEFAULT_PIPELINE_START_RUN_SCRIPT = "/home/rbowen/pi/pipeline/dist/scripts/start-run.js";
export const DEFAULT_PIPELINE_STATUS_SCRIPT = "/home/rbowen/pi/pipeline/dist/scripts/run-status.js";
export const DEFAULT_PIPELINE_DECIDE_SCRIPT = "/home/rbowen/pi/pipeline/dist/scripts/approve-run.js";
const PIPELINE_ACTOR = "rbowen";
const RUN_ID_RE = /^[A-Za-z0-9._:-]+$/;

/** Submission identity the pinned release start-run CLI enforces
 * (--request-id must be a lowercase UUID; BAD_ARGS otherwise). Mirrors the
 * CLI's SUBMISSION_ID_RE. */
const REQUEST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface PipelineRunRequest {
  /** Lowercase-UUID submission identity. Generated server-side when the
   * caller does not supply one, so every spawned CLI always carries a valid
   * --request-id. */
  requestId?: string;
  /** Git origin URL identifying the repository (the run's clone source).
   * Resolved from the picked workspace by the route; a host path never
   * crosses this boundary. */
  repoOrigin: string;
  goal: string;
  sketches?: string[];
}

/** The HTTP wire shape the browser sends (POST /api/pipeline-runs). The
 * browser still speaks workspaces: repoPath is the picked workspace, and the
 * route resolves its git origin before anything downstream sees the run. */
export interface PipelineRunBody {
  requestId?: string;
  repoPath: string;
  goal: string;
  sketches?: string[];
}

export type PipelineRunResult = { ok: true; projectRunId: string } | { ok: false; reason: string; detail: string };

export interface PipelineRunDelegate {
  run(request: PipelineRunRequest): Promise<PipelineRunResult>;
}

export type PipelineStatusResult = { ok: true; view: Record<string, unknown> } | { ok: false; reason: string; detail: string };
export type PipelineDecisionResult = { ok: true; receipt: Record<string, unknown> } | { ok: false; reason: string; detail: string };

export interface PipelineStatusDelegate {
  status(runId: string): Promise<PipelineStatusResult>;
}

export interface PipelineDecisionDelegate {
  decide(runId: string, decision: "approve" | "revise", actor: string): Promise<PipelineDecisionResult>;
}

/** Spawn delegate for the pipeline status/decision CLIs. Same trust domain as
 * ChildPipelineRunClient: this process spawns them, the browser never sees
 * Temporal. Success output of both CLIs is one JSON line; failure JSON lines
 * ({ok:false,...}) and non-JSON exits map to typed ok:false results. */
export class ChildPipelineCommandClient implements PipelineStatusDelegate, PipelineDecisionDelegate {
  private readonly statusScript: string;
  private readonly decideScript: string;
  private readonly spawnImpl: SpawnLike;

  constructor(options: { statusScript?: string; decideScript?: string; spawnImpl?: SpawnLike } = {}) {
    this.statusScript = options.statusScript ?? process.env["PI_WEB_PIPELINE_STATUS"] ?? DEFAULT_PIPELINE_STATUS_SCRIPT;
    this.decideScript = options.decideScript ?? process.env["PI_WEB_PIPELINE_DECIDE"] ?? DEFAULT_PIPELINE_DECIDE_SCRIPT;
    this.spawnImpl = options.spawnImpl ?? ((command, args) => spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] }));
  }

  async status(runId: string): Promise<PipelineStatusResult> {
    return this.toResult(await this.collectCli(this.spawnCli(this.statusScript, ["--run", runId])), (parsed) =>
      parsed["ok"] === true ? { ok: true as const, view: parsed } : undefined);
  }
  async decide(runId: string, decision: "approve" | "revise", actor: string): Promise<PipelineDecisionResult> {
    const binding = await this.openCardBinding(runId);
    if (binding === undefined) return { ok: false, reason: "review_required", detail: "no open decision card to review on this run" };
    const receipt = parsedReceiptIsObject(await this.collectCli(this.spawnCli(this.decideScript, ["--run", runId, "--decision", decision, "--actor", actor, "--card", JSON.stringify(binding)])));
    return this.toResult(receipt.collected, () => (receipt.value === undefined ? undefined : { ok: true as const, receipt: receipt.value }));
  }

  /** The decide CLI refuses a decision without the reviewed card's identity
   * (--card; review-required otherwise). The browser only knows the run id,
   * so the open card is read from the status view and bound here — same
   * contract as the lineage-A gateway's client-supplied binding.
   * rootExecutionId is the view's executionRunId; approve-run's parseCard
   * validates every field again. */
  private async openCardBinding(runId: string): Promise<Record<string, unknown> | undefined> {
    const status = await this.status(runId);
    if (!status.ok) return undefined;
    const card = status.view["card"];
    const rootExecutionId = status.view["executionRunId"];
    if (!isRecord(card) || typeof rootExecutionId !== "string") return undefined;
    const binding: Record<string, unknown> = {
      rootExecutionId,
      targetExecutionId: card["targetExecutionId"],
      stage: card["stage"],
      questionId: card["questionId"],
      revision: card["revision"],
      artifactSha256: card["artifactSha256"],
    };
    const valid = typeof binding["targetExecutionId"] === "string"
      && (binding["stage"] === "sketches" || binding["stage"] === "modules")
      && typeof binding["questionId"] === "string" && binding["questionId"] !== ""
      && typeof binding["revision"] === "number" && Number.isSafeInteger(binding["revision"]) && binding["revision"] >= 1
      && typeof binding["artifactSha256"] === "string";
    return valid ? binding : undefined;
  }

  private spawnCli(script: string, args: string[]): ChildProcess {
    return this.spawnImpl(process.execPath, [script, ...args]);
  }

  private async collectCli(child: ChildProcess): Promise<CollectedCliOutput> {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const code = await new Promise<number | null>((resolve, reject) => {
      child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.on("error", reject);
      child.on("close", resolve);
    });
    const stdoutText = Buffer.concat(stdout).toString("utf8");
    const stderrText = Buffer.concat(stderr).toString("utf8");
    return { code, parsed: parseLastJsonLine(stdoutText), stdoutText, stderrText };
  }

  private toResult<T extends { ok: true } | { ok: false; reason: string; detail: string }>(
    collected: CollectedCliOutput,
    success: (parsed: Record<string, unknown>) => T | undefined,
  ): T | { ok: false; reason: string; detail: string } {
    const { code, parsed, stdoutText, stderrText } = collected;
    if (code === 0) {
      const mapped = parsed === undefined ? undefined : success(parsed);
      if (mapped !== undefined) return mapped;
      return { ok: false, reason: "invalid_cli_output", detail: `CLI exited 0 without a success JSON line: ${tail(stdoutText) || tail(stderrText)}` };
    }
    if (parsed?.["ok"] === false) {
      return {
        ok: false,
        reason: typeof parsed["reason"] === "string" ? parsed["reason"] : "cli_failed",
        detail: typeof parsed["detail"] === "string" ? parsed["detail"] : "",
      };
    }
    return { ok: false, reason: `cli_exit_${code === null ? "signal" : String(code)}`, detail: tail(stderrText) || tail(stdoutText) };
  }
}

type SpawnLike = (command: string, args: string[]) => ChildProcess;

interface CollectedCliOutput { code: number | null; parsed: Record<string, unknown> | undefined; stdoutText: string; stderrText: string }

export class ChildPipelineRunClient implements PipelineRunDelegate {
  private readonly scriptPath: string;
  private readonly spawnImpl: SpawnLike;

  constructor(options: { scriptPath?: string; spawnImpl?: SpawnLike } = {}) {
    this.scriptPath = options.scriptPath ?? process.env["PI_WEB_PIPELINE_START_RUN"] ?? DEFAULT_PIPELINE_START_RUN_SCRIPT;
    this.spawnImpl = options.spawnImpl ?? ((command, args) => spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] }));
  }

  async run(request: PipelineRunRequest): Promise<PipelineRunResult> {
    const goalDir = await mkdtemp(join(tmpdir(), "pi-web-pipeline-goal-"));
    const goalFile = join(goalDir, "goal.txt");
    try {
      await writeFile(goalFile, request.goal, "utf8");
      const args = [
        this.scriptPath,
        "--request-id", request.requestId ?? randomUUID(),
        "--origin", request.repoOrigin,
        "--goal-file", goalFile,
        ...(request.sketches ?? []).flatMap((sketch) => ["--sketch", sketch]),
        "--actor", PIPELINE_ACTOR,
      ];
      return await this.collect(this.spawnImpl(process.execPath, args));
    } finally {
      await rm(goalDir, { recursive: true, force: true });
    }
  }

  private async collect(child: ChildProcess): Promise<PipelineRunResult> {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const code = await new Promise<number | null>((resolve, reject) => {
      child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.on("error", reject);
      child.on("close", resolve);
    });
    const stdoutText = Buffer.concat(stdout).toString("utf8");
    const parsed = parseLastJsonLine(stdoutText);
    if (code === 0) {
      if (parsed?.["ok"] === true && typeof parsed["projectRunId"] === "string") {
        return { ok: true, projectRunId: parsed["projectRunId"] };
      }
      return { ok: false, reason: "invalid_cli_output", detail: `start-run exited 0 without a success JSON line: ${tail(stdoutText) || tail(Buffer.concat(stderr).toString("utf8"))}` };
    }
    if (parsed?.["ok"] === false) {
      return {
        ok: false,
        reason: typeof parsed["reason"] === "string" ? parsed["reason"] : "cli_failed",
        detail: typeof parsed["detail"] === "string" ? parsed["detail"] : "",
      };
    }
    return { ok: false, reason: `cli_exit_${code === null ? "signal" : String(code)}`, detail: tail(Buffer.concat(stderr).toString("utf8")) || tail(stdoutText) };
  }
}

/** Origin resolution seam: the route maps the picked workspace path to the
 * repository's git origin. Default reads `git remote get-url origin`; tests
 * inject fakes. A typed failure (no_git_origin / origin_invalid) becomes a
 * 400 — the run never spawns without a clonable origin. */
export type RepoOriginResolver = (repoPath: string) => Promise<{ ok: true; origin: string } | { ok: false; reason: "no_git_origin" | "origin_invalid"; detail: string }>;

/** The default resolver: `git -C <workspace> remote get-url origin`. A
 * workspace without an origin remote, or whose origin resolves to a local
 * path (git remotes may point at directories — a host path by another name,
 * useless to the containerised stack), fails typed. */
export const gitRemoteOrigin: RepoOriginResolver = async (repoPath) => {
  let url: string;
  try {
    url = (await execFileAsync("git", ["-C", repoPath, "remote", "get-url", "origin"])).trim();
  } catch (error) {
    const message = error instanceof Error ? error.message : JSON.stringify(error);
    return { ok: false, reason: "no_git_origin", detail: `workspace has no git origin to clone from: ${tail(message)}` };
  }
  if (!isValidRepoOrigin(url)) return { ok: false, reason: "origin_invalid", detail: `git origin is not a network URL: ${url}` };
  return { ok: true, origin: url };
};

/** Origin shape law (shared with the pipeline side via the alignment
 * contract): a clonable git URL (https/ssh/git scp-syntax), or a bare
 * repository NAME that the cloning environment's git config resolves
 * (url.insteadOf). Host-path forms — leading "/", "~", dot segments,
 * file:// — are rejected: the pipeline stack clones from origins, and a
 * container holds no host paths. */
export function isValidRepoOrigin(value: string): boolean {
  if (value === "" || /\s/.test(value)) return false;
  if (/^(?:\/|~\/|\.\.?\/)/.test(value)) return false;
  if (/^file:\/\//i.test(value)) return false;
  if (/^(?:https?|ssh|git|ftps?):\/\/\S+$/i.test(value)) return true;
  if (/^git@[^\s:]+:\S+$/.test(value)) return true;
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value);
}

/** git env for resolving a workspace's repo: the inherited env minus the
 * per-invocation repo override variables. A server process can legitimately
 * inherit GIT_DIR & friends (deploy script wrappers set them), and `git -C
 * <workspace>` must resolve the WORKSPACE's repo, not whichever repo the
 * wrapper pointed at. Global config (identity, url.insteadOf rewrites) is
 * kept — origin resolution must match what this user's git does. */
export function gitEnvWithoutRepoOverrides(): NodeJS.ProcessEnv {
  const repoOverrides = new Set(["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]);
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !repoOverrides.has(key)));
}

const execFileAsync = (command: string, args: string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(command, args, { encoding: "utf8", env: gitEnvWithoutRepoOverrides() }, (error, stdout) => {
      if (error !== null) {
        reject(new Error(error.message !== "" ? error.message : `${command} ${args.join(" ")} failed`));
        return;
      }
      resolve(stdout);
    });
  });

/** Register the pipeline run routes. Machine-local by construction: they are
 * plain app routes, never exposed through the /api/machines/:id proxy. */
export function registerPipelineRoutes(
  app: FastifyInstance,
  runner: PipelineRunDelegate = new ChildPipelineRunClient(),
  commands: PipelineStatusDelegate & PipelineDecisionDelegate = new ChildPipelineCommandClient(),
  options: { resolveRepoOrigin?: RepoOriginResolver } = {},
): void {
  const resolveRepoOrigin = options.resolveRepoOrigin ?? gitRemoteOrigin;
  app.post("/api/pipeline-runs", async (request, reply) => {
    const body = parseRunBody(request.body);
    if (body === undefined) return reply.code(400).send({ ok: false, reason: "invalid_input", detail: "body must be {repoPath, goal, sketches?}" });
    const invalid = validate(body);
    if (invalid !== undefined) return reply.code(400).send({ ok: false, reason: "invalid_input", detail: invalid });
    const origin = await resolveRepoOrigin(body.repoPath);
    if (!origin.ok) return reply.code(400).send({ ok: false, reason: origin.reason, detail: origin.detail });
    const sketches = [...(body.sketches ?? []), ...sketchesFromGoal(body.goal)];
    try {
      return await reply.code(200).send(await runner.run({ ...(body.requestId === undefined ? {} : { requestId: body.requestId }), repoOrigin: origin.origin, goal: body.goal, sketches }));
    } catch (error) {
      return reply.code(200).send({ ok: false, reason: "cli_spawn_failed", detail: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get<{ Params: { runId: string } }>("/api/pipeline-runs/:runId/status", async (request, reply) => {
    const { runId } = request.params;
    if (!RUN_ID_RE.test(runId)) return reply.code(400).send({ ok: false, reason: "invalid_input", detail: "runId must match [A-Za-z0-9._:-]+" });
    try {
      return await reply.code(200).send(await commands.status(runId));
    } catch (error) {
      return reply.code(200).send({ ok: false, reason: "cli_spawn_failed", detail: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post<{ Params: { runId: string } }>("/api/pipeline-runs/:runId/decision", async (request, reply) => {
    const { runId } = request.params;
    if (!RUN_ID_RE.test(runId)) return reply.code(400).send({ ok: false, reason: "invalid_input", detail: "runId must match [A-Za-z0-9._:-]+" });
    const body = isRecord(request.body) ? request.body : {};
    const decision = body["decision"];
    if (decision !== "approve" && decision !== "revise") return reply.code(400).send({ ok: false, reason: "invalid_input", detail: "body must be {decision: \"approve\"|\"revise\", actor?}" });
    const actor = typeof body["actor"] === "string" && body["actor"].trim() !== "" ? body["actor"].trim() : PIPELINE_ACTOR;
    try {
      return await reply.code(200).send(await commands.decide(runId, decision, actor));
    } catch (error) {
      return reply.code(200).send({ ok: false, reason: "cli_spawn_failed", detail: error instanceof Error ? error.message : String(error) });
    }
  });
}

function parseRunBody(value: unknown): PipelineRunBody | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value["repoPath"] !== "string" || typeof value["goal"] !== "string") return undefined;
  const sketches = value["sketches"];
  if (sketches !== undefined && !isStringArray(sketches)) return undefined;
  const requestId = typeof value["requestId"] === "string" && REQUEST_ID_RE.test(value["requestId"]) ? value["requestId"] : undefined;
  return {
    ...(requestId === undefined ? {} : { requestId }),
    repoPath: value["repoPath"],
    goal: value["goal"],
    ...(sketches === undefined ? {} : { sketches }),
  };
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function validate(body: PipelineRunBody): string | undefined {
  if (!isAbsolute(body.repoPath)) return "repoPath must be an absolute path";
  if (!existsSync(body.repoPath) || !statSync(body.repoPath).isDirectory()) return `repoPath does not exist: ${body.repoPath}`;
  if (body.goal.trim() === "") return "goal must be a non-empty string";
  for (const sketch of body.sketches ?? []) {
    if (typeof sketch !== "string" || !isAbsolute(sketch)) return "sketches must be an array of absolute file paths";
  }
  return undefined;
}

/** Server-side path attachments: absolute file paths written in the goal text
 * that exist on this machine ride along as sketch context. The goal text itself
 * is passed through verbatim; explicit sketches win and duplicates drop. */
export function sketchesFromGoal(goal: string): string[] {
  const candidates = goal.match(/(?:\/[^\s,;"')\]]+)/g) ?? [];
  const seen = new Set<string>();
  const found: string[] = [];
  for (const candidate of candidates) {
    try {
      if (seen.has(candidate) || !statSync(candidate).isFile()) continue;
    } catch {
      continue;
    }
    seen.add(candidate);
    found.push(candidate);
  }
  return found;
}

/** Type-guard form of the receipt check (lint: no type assertions). */
function parsedReceiptIsObject(collected: CollectedCliOutput): { collected: CollectedCliOutput; value: Record<string, unknown> | undefined } {
  const parsed = collected.parsed;
  const receipt = parsed?.["receipt"];
  return { collected, value: parsed?.["ok"] === true && isPlainCliRecord(receipt) ? receipt : undefined };
}

function isPlainCliRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseLastJsonLine(text: string): Record<string, unknown> | undefined {
  const lines = text.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  const last = lines.at(-1);
  if (last === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(last);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tail(text: string, max = 500): string {
  return text.trim().slice(-max);
}
