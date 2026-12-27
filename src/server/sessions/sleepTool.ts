import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";

/** Upper bound for one sleep call; longer waits belong in chained sleep calls so queued messages can land between them. */
export const SLEEP_MAX_SECONDS = 900;

/** The bound as prompt text; template-expressions lint bans bare numbers in templates. */
const SLEEP_MAX_SECONDS_TEXT = String(SLEEP_MAX_SECONDS);

/** Why a parked sleep ended before its timer fired. */
export type SleepInterruptReason = "message" | "abort";

/**
 * Outcome of one parked sleep. `seconds` is the wall time the sleep actually
 * held the run, which is the number the interrupted case reports so the model
 * knows how much of its wait it got.
 */
export type SleepOutcome =
  | { kind: "elapsed"; seconds: number }
  | { kind: "interrupted"; reason: SleepInterruptReason; seconds: number };

/**
 * Daemon-side park for the sleep tool. Resolves when the requested seconds
 * elapse, the run is aborted, or a user message is queued for the session —
 * the queued-message wake is what lets a conversation continue while an agent
 * waits instead of pinning the run for the whole duration.
 */
export interface SleepToolDeps {
  park(sessionId: string, seconds: number, signal: AbortSignal): Promise<SleepOutcome>;
}

const SleepParams = Type.Object({
  seconds: Type.Number({
    description: `How long to wait, in seconds (1-${SLEEP_MAX_SECONDS_TEXT}).`,
    minimum: 1,
    maximum: SLEEP_MAX_SECONDS,
  }),
});

function outcomeText(outcome: SleepOutcome): string {
  if (outcome.kind === "elapsed") {
    return `Slept ${String(outcome.seconds)}s. If you are waiting on an external event, prefer ending your turn and letting a notification wake you over repeated sleeps.`;
  }
  if (outcome.reason === "message") {
    return `Sleep ended after ${String(outcome.seconds)}s: a user message is queued and will be delivered at this run's next turn boundary. Finish the current tool batch promptly so the message reaches you; do not start new work first.`;
  }
  return `Sleep ended after ${String(outcome.seconds)}s: the run was stopped.`;
}

/**
 * Custom tool that parks the run for a bounded wait and ends early the moment
 * the user queues a message or stops the run. It exists so agents never wait
 * by sleeping in bash: a bash sleep holds the run blind for its whole duration
 * and delays every queued user message behind it, while this tool hands the
 * wait to the daemon, which wakes the run as soon as there is something to
 * respond to.
 */
export function createSleepToolDefinition(deps: SleepToolDeps) {
  return defineTool<typeof SleepParams, SleepOutcome>({
    name: "sleep",
    label: "Sleep",
    description: `Park this run for a bounded wait (1-${SLEEP_MAX_SECONDS_TEXT}s). Ends early the moment the user queues a message or stops the run, so a conversation can continue while you wait. Sleeping in bash is banned; use this tool instead.`,
    promptSnippet: "sleep: park the run for a wait that ends early when a user message or stop arrives (bash sleep is banned)",
    promptGuidelines: [
      "Never wait by sleeping in bash or powershell; a bash sleep holds the run blind and delays the user's queued messages behind it. Call the sleep tool instead — the user's next message ends it early and reaches you at the next turn boundary.",
      "For waits on external events (CI, deploys, pipeline runs) prefer the notification/wait tools and ending your turn; use sleep only for short, bounded waits where no wake source exists.",
    ],
    parameters: SleepParams,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const outcome = await deps.park(ctx.sessionManager.getSessionId(), params.seconds, signal ?? new AbortController().signal);
      return {
        content: [{ type: "text", text: outcomeText(outcome) }],
        details: outcome,
      };
    },
  });
}
