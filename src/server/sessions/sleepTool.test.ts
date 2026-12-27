import { describe, expect, it, vi } from "vitest";
import { PiSessionService } from "./piSessionService.js";
import { CapturingSessionEventHub, fakeRuntime, runtimeCreator, sessionGateway, sessionRecord, sessionRef, stubExtensionToolContext, testModelRuntime } from "./piSessionService.testSupport.js";
import { createSleepToolDefinition, SLEEP_MAX_SECONDS, type SleepOutcome, type SleepToolDeps } from "./sleepTool.js";

const TEST_AGENT_DIR = "/tmp/pi-web-test-agent";

function serviceOverFake(fake: ReturnType<typeof fakeRuntime>): PiSessionService {
  return new PiSessionService(new CapturingSessionEventHub(), {
    agentDir: TEST_AGENT_DIR,
    modelRuntime: testModelRuntime,
    createAgentRuntime: runtimeCreator(fake.runtime),
    sessionManager: sessionGateway([sessionRecord(fake.runtime.session.sessionId)]),
    heartbeatIntervalMs: 60_000,
  });
}

/**
 * The service's park surface, wired into the sleep tool's deps in production.
 * `parkSleep` is private on the class; the bracket reach keeps the real park
 * state machine under test instead of a look-alike fake.
 */
function parkOf(service: PiSessionService): SleepToolDeps["park"] {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- testing the private park state machine through its production surface.
  const park = (service as unknown as { parkSleep: SleepToolDeps["park"] }).parkSleep;
  return (sessionId, seconds, signal) => park.call(service, sessionId, seconds, signal);
}

describe("PiSessionService sleep park", () => {
  it("resolves a parked sleep when its timer elapses", async () => {
    vi.useFakeTimers();
    const service = serviceOverFake(fakeRuntime("sleep-elapsed"));
    const controller = new AbortController();
    let outcome: SleepOutcome | undefined;
    void parkOf(service)("sleep-elapsed", 5, controller.signal).then((resolved) => { outcome = resolved; });

    await vi.advanceTimersByTimeAsync(5_000);

    expect(outcome).toEqual({ kind: "elapsed", seconds: 5 });
    expect(controller.signal.aborted).toBe(false);
    await service.dispose();
  });

  it("ends a parked sleep early when a user message is queued", async () => {
    const fake = fakeRuntime("sleep-wake", { isStreaming: true });
    const service = serviceOverFake(fake);
    const controller = new AbortController();
    let outcome: SleepOutcome | undefined;
    void parkOf(service)("sleep-wake", 300, controller.signal).then((resolved) => { outcome = resolved; });

    await service.prompt(sessionRef("sleep-wake"), "Change of plans");

    expect(outcome).toEqual({ kind: "interrupted", reason: "message", seconds: 0 });
    expect(controller.signal.aborted).toBe(false);
    // The wake is not a cancellation of the message: it still steers the run.
    expect(fake.calls.prompt).toEqual([{ text: "Change of plans", options: { streamingBehavior: "steer" } }]);
    await service.dispose();
  });

  it("ends parked sleeps when the stop button aborts the run", async () => {
    const fake = fakeRuntime("sleep-stop");
    const service = serviceOverFake(fake);
    await service.status(sessionRef("sleep-stop"));
    const controller = new AbortController();
    let outcome: SleepOutcome | undefined;
    void parkOf(service)("sleep-stop", 300, controller.signal).then((resolved) => { outcome = resolved; });

    await service.abort(sessionRef("sleep-stop"));

    expect(outcome).toEqual({ kind: "interrupted", reason: "abort", seconds: 0 });
    expect(fake.calls.abort).toBe(1);
    await service.dispose();
  });

  it("ends parked sleeps when the service disposes", async () => {
    const service = serviceOverFake(fakeRuntime("sleep-dispose"));
    const controller = new AbortController();
    let outcome: SleepOutcome | undefined;
    void parkOf(service)("sleep-dispose", 300, controller.signal).then((resolved) => { outcome = resolved; });

    await service.dispose();

    expect(outcome).toEqual({ kind: "interrupted", reason: "abort", seconds: 0 });
  });
});

describe("createSleepToolDefinition", () => {
  const park = vi.fn<SleepToolDeps["park"]>();

  function toolFor(outcome: SleepOutcome) {
    park.mockReset().mockResolvedValue(outcome);
    return createSleepToolDefinition({ park });
  }

  it("advertises the bounded interruptible wait", () => {
    const tool = toolFor({ kind: "elapsed", seconds: 5 });
    expect(tool.name).toBe("sleep");
    expect(tool.description).toContain("Ends early the moment the user queues a message or stops the run");
    expect(tool.promptSnippet).toContain("bash sleep is banned");
    expect(tool.promptGuidelines?.some((line) => line.startsWith("Never wait by sleeping in bash"))).toBe(true);
    expect(tool.promptGuidelines?.some((line) => line.startsWith("For waits on external events"))).toBe(true);
  });

  it("bounds seconds in its parameter schema", () => {
    const tool = toolFor({ kind: "elapsed", seconds: 1 });
    expect(tool.parameters).toMatchObject({
      type: "object",
      required: ["seconds"],
      properties: { seconds: { type: "number", minimum: 1, maximum: SLEEP_MAX_SECONDS } },
    });
  });

  const outcomeCases: { label: string; outcome: SleepOutcome; fragment: string }[] = [
    { label: "an elapsed wait", outcome: { kind: "elapsed", seconds: 12 }, fragment: "Slept 12s" },
    { label: "a queued message", outcome: { kind: "interrupted", reason: "message", seconds: 4 }, fragment: "a user message is queued" },
    { label: "a stop", outcome: { kind: "interrupted", reason: "abort", seconds: 9 }, fragment: "the run was stopped" },
  ];

  it.each(outcomeCases)("reports $label in the result text and details", async ({ outcome, fragment }) => {
    const tool = toolFor(outcome);
    const signal = new AbortController().signal;

    const result = await tool.execute("call-1", { seconds: 30 }, signal, () => undefined, stubExtensionToolContext());

    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- stringContaining yields `any` against the loosely typed result shape.
    expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining(fragment) });
    expect(result.details).toEqual(outcome);
    expect(park).toHaveBeenCalledWith("session-1", 30, signal);
  });
});
