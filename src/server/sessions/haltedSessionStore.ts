import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { piWebDataDir } from "../../config.js";

/** What a halted session had waiting, so that resume can send it again. */
export interface HaltedSession {
  cwd: string;
  queued: { steering: string[]; followUp: string[] };
  /** Subsessions halted together with this one, which resume with it. */
  children: string[];
}

/** The daemon-owned record of halted sessions. Other processes may read the file to leave halted sessions alone. */
export class HaltedSessionStore {
  private sessions: Map<string, HaltedSession> | undefined;

  constructor(private readonly path: string = join(piWebDataDir(), "halted-sessions.json")) {}

  get(sessionId: string): HaltedSession | undefined {
    return this.load().get(sessionId);
  }

  has(sessionId: string): boolean {
    return this.load().has(sessionId);
  }

  set(sessionId: string, halted: HaltedSession): void {
    this.load().set(sessionId, halted);
    this.save();
  }

  delete(sessionId: string): void {
    if (this.load().delete(sessionId)) this.save();
  }

  private load(): Map<string, HaltedSession> {
    if (this.sessions !== undefined) return this.sessions;
    try {
      // The file is written only by this class, so its shape is taken as written.
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Record<string, HaltedSession>;
      this.sessions = new Map(Object.entries(parsed));
    } catch (error: unknown) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      this.sessions = new Map();
    }
    return this.sessions;
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(`${this.path}.new`, JSON.stringify(Object.fromEntries(this.load())), { mode: 0o600 });
    renameSync(`${this.path}.new`, this.path);
  }
}
