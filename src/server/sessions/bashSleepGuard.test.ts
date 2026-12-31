import type { ExtensionAPI, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { createBashSleepGuardExtension, invokesSleep } from "./bashSleepGuard.js";

describe("invokesSleep", () => {
const scanCases: [command: string, expected: boolean][] = [
    // Direct invocations, shell operators, and common wrappers.
    ["sleep 45 && journalctl --user -u orchestrator-bridge --no-pager", true],
    ["ls && sleep 10", true],
    ["(sleep 5)", true],
    ["sleep", true],
    ["SLEEP 10", true],
    ["timeout 10 sleep 600", true],
    ["nohup sleep 300", true],
    ["sudo sleep 100", true],
    ["time sleep 5", true],
    ["xargs sleep 5", true],
    // Nested shell scripts, quoted or not.
    ["bash -c 'sleep 5'", true],
    ['bash -c "sleep 30 && tail -f log"', true],
    ['bash -c "echo hi" && sleep 3', true],
    ["bash -c 'bash -c \"sleep 2\"'", true],
    ["sh -c 'sleep 5'", true],
    // PowerShell.
    ["Start-Sleep -Seconds 5", true],
    ["start-sleep 3", true],
    ["pwsh -Command 'Start-Sleep 5'", true],
    // Mentions of sleep in arguments are not invocations.
    ["echo sleep", false],
    ["echo 'sleep tight'", false],
    ["grep sleep file.txt", false],
    ["journalctl --user -u bridge | grep -c sleep", false],
    ["python3 -c 'import time; time.sleep(5)'", false],
    ['bash -c "grep sleep /var/log/auth.log"', false],
    ["git commit -m \"sleep tighter\"", false],
    ["ls -la", false],
    // Shell keywords and groups put the next word in command position.
    ["for i in 1 2; do sleep 5; done", true],
    ["if x; then sleep 3; fi", true],
    ["if x; then y; else sleep 3; fi", true],
    ["{ sleep 3; }", true],
    ["bash -lc 'sleep 5'", true],
    ['echo "$(sleep 5)"', true],
    ["bash <<'EOF'\nsleep 5\nEOF", true],
    ["cat <<EOF\ndon't\nEOF\nsleep 5", true],
    // Quoted operators, comments and heredoc data are not invocations.
    ['grep "a\\|sleep" file', false],
    ['grep -E "x|sleep" file', false],
    ["ls # then; sleep 5", false],
    ["cat > s.py <<'EOF'\nsleep = 1\nEOF", false],
  ];

  it.each(scanCases)("scans %s → %s", (command, expected) => {
    expect(invokesSleep(command)).toBe(expected);
  });
});

describe("createBashSleepGuardExtension", () => {
  function toolCallEvent(toolName: string, input: Record<string, unknown>): ToolCallEvent {
    return { type: "tool_call", toolCallId: "t-1", toolName, input };
  }

  function guard() {
    const registered = createBashSleepGuardExtension();
    if (typeof registered === "function" || !("factory" in registered)) throw new Error("bash-sleep-guard must be the inline-object extension shape");
    let handler: ((event: ToolCallEvent) => ToolCallEventResult | undefined) | undefined;
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- only the tool_call registration surface is under test; the full ExtensionAPI is pi's own runtime.
    const pi = {
      on: (_event: "tool_call", fn: (event: ToolCallEvent) => ToolCallEventResult | undefined) => {
        handler = fn;
        return () => undefined;
      },
    } as ExtensionAPI;
    void registered.factory(pi);
    if (handler === undefined) throw new Error("bash-sleep-guard registered no tool_call handler");
    return { registered, handle: handler };
  }

  it("registers as a non-replaceable hidden builtin", () => {
    const { registered } = guard();
    expect(registered.name).toBe("bash-sleep-guard");
    expect(registered.builtin).toBe(true);
    expect(registered.replaceable).toBe(false);
    expect(registered.hidden).toBe(true);
  });

  it("blocks a bash sleep naming the replacement, without ending the run", () => {
    const { handle } = guard();
    const result = handle(toolCallEvent("bash", { command: "sleep 45 && journalctl --user -u bridge" }));
    expect(result?.block).toBe(true);
    expect(result?.terminate).toBeUndefined();
    expect(result?.reason).toEqual(expect.stringContaining("End your turn"));
  });

  it("blocks a powershell Start-Sleep", () => {
    const { handle } = guard();
    expect(handle(toolCallEvent("powershell", { command: "Start-Sleep -Seconds 600" }))?.block).toBe(true);
  });

  it("blocks a timed browser wait but not a wait for text", () => {
    const { handle } = guard();
    expect(handle(toolCallEvent("browser_wait_for", { time: 5 }))?.block).toBe(true);
    expect(handle(toolCallEvent("browser_wait_for", { text: "Ready" }))).toBeUndefined();
  });

  const passCases: { label: string; toolName: string; input: Record<string, unknown> }[] = [
    { label: "benign bash", toolName: "bash", input: { command: "ls -la" } },
    { label: "bash that only mentions sleep", toolName: "bash", input: { command: "echo sleep" } },
    { label: "another tool carrying the word", toolName: "read", input: { path: "/tmp/x" } },
    { label: "a non-string command", toolName: "bash", input: { command: 42 } },
    { label: "an empty command", toolName: "bash", input: { command: "" } },
  ];

  it.each(passCases)("passes through $label", ({ toolName, input }) => {
    const { handle } = guard();
    expect(handle(toolCallEvent(toolName, input))).toBeUndefined();
  });
});
