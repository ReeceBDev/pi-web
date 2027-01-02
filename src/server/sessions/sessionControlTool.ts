import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";

export interface SessionControlDeps {
  halt(ref: { id: string; cwd: string }): Promise<unknown>;
  resume(ref: { id: string; cwd: string }): Promise<void>;
}

const SessionControlParams = Type.Object({
  action: Type.Enum(["halt", "resume"], { description: "halt stops the session mid-run and keeps its history; resume continues a halted session." }),
  sessionId: Type.String({ description: "The session to halt or resume." }),
  cwd: Type.Optional(Type.String({ description: "Working directory of that session. Defaults to this session's working directory." })),
});

/** Lets an agent halt another session mid-run and resume it later. */
export function createSessionControlToolDefinition(ownCwd: string, deps: SessionControlDeps) {
  return defineTool({
    name: "session_control",
    label: "Session control",
    description: "Halt a running session (its subsessions too) or resume a halted one. Both are safe to repeat. A command cut off by a halt is not continued.",
    promptSnippet: "session_control: halt or resume another session",
    parameters: SessionControlParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (params.sessionId === ctx.sessionManager.getSessionId()) throw new Error("A session cannot halt or resume itself");
      const ref = { id: params.sessionId, cwd: params.cwd ?? ownCwd };
      await (params.action === "halt" ? deps.halt(ref) : deps.resume(ref));
      return {
        content: [{ type: "text", text: `${params.action === "halt" ? "Halted" : "Resumed"} session ${params.sessionId}.` }],
        details: {},
      };
    },
  });
}
