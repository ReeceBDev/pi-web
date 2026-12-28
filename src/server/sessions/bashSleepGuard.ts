import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";

/**
 * Bounce text returned when a sleep invocation is blocked. It names the
 * replacement behaviour so the model can correct course in one step instead of
 * retrying the banned command.
 */
const SLEEP_BOUNCE_REASON = "bash/powershell sleep is banned in this harness: it holds the run blind for the whole duration and delays every queued user message behind it. For a timed wait, call the sleep tool — it parks the run and ends early the moment a user message or stop arrives. For waits on external events, prefer the notification/wait tools or end your turn and let a notification wake you. Do not retry sleep in the shell.";

/** Wrappers that are skipped when deciding which token is the command word. */
const WRAPPERS = new Set(["timeout", "nohup", "stdbuf", "env", "sudo", "nice", "setsid", "script", "watch", "xargs", "strace", "time", "busybox", "bash", "sh", "dash", "zsh", "powershell", "pwsh"]);

/** Shells whose `-c`/`-Command` argument is a nested script worth re-scanning. */
const SHELLS = new Set(["bash", "sh", "dash", "zsh", "powershell", "pwsh"]);

/** Shell operators that put the next token in command position. */
const OPERATORS = new Set([";", "|", "&", "(", ")", "`"]);

/** The banned commands, matched on basename, case-insensitive (`Start-Sleep` covers PowerShell). */
const SLEEP_COMMANDS = new Set(["sleep", "start-sleep"]);

function stripQuotes(token: string): string {
  if (token.length >= 2 && ((token.startsWith(`"`) && token.endsWith(`"`)) || (token.startsWith(`'`) && token.endsWith(`'`)))) return token.slice(1, -1);
  return token;
}

function basename(token: string): string {
  return token.split("/").pop() ?? token;
}

function isFlag(token: string): boolean {
  return stripQuotes(token).startsWith("-") && stripQuotes(token) !== "-";
}

function isNumber(token: string): boolean {
  return /^[0-9.]+[smh]?$/.test(token);
}

function isAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function isScriptFlag(token: string): boolean {
  const word = stripQuotes(token).toLowerCase();
  return word === "-c" || word === "-command" || word === "/c";
}

/**
 * True when the command line actually invokes `sleep` (or PowerShell's
 * `Start-Sleep`), either as the first command, after a shell operator, or
 * behind common wrappers such as `timeout 10 sleep 600` or `bash -c "sleep 5"`.
 *
 * The scan is deliberately a command-position walk, not a substring search: an
 * argument that merely mentions sleep (`echo sleep`, `grep sleep file`) is not
 * an invocation and must pass. Quote characters are dropped before the walk so
 * a quoted script (`bash -c "sleep 5"`) scans exactly like the unquoted form.
 * Exotic wrapper chains beyond {@link WRAPPERS} are not recognised; the bounce
 * text, not silent pass-through, is the answer for anything the scan misses on
 * retry.
 */
export function invokesSleep(command: string): boolean {
  const normalized = command
    .replace(/\$\(/g, " ( ")
    .replace(/&&/g, " ; ")
    .replace(/\|\|/g, " ; ")
    .replace(/[;|&`()\n]/g, " ; ")
    // Quotes cannot survive whitespace tokenization, so they are dropped up
    // front and a quoted script tokenizes like the bare one.
    .replace(/["']/g, " ");
  const tokens = normalized.split(/\s+/).filter((token) => token !== "");

  let index = 0;
  while (index < tokens.length) {
    const raw: string = tokens[index] ?? "";
    const word = stripQuotes(raw);
    const base = basename(word).toLowerCase();

    if (SLEEP_COMMANDS.has(base)) return true;

    const next = tokens[index + 1];
    if (SHELLS.has(base) && next !== undefined && isScriptFlag(next)) {
      const script = tokens[index + 2];
      if (script !== undefined && invokesSleep(stripQuotes(script))) return true;
    }

    if (OPERATORS.has(word) || WRAPPERS.has(base) || isFlag(raw) || isNumber(raw) || isAssignment(raw)) {
      index += 1;
      continue;
    }

    // A real command word that is not sleep: everything up to the next shell
    // operator belongs to that command, so sleep there is an argument, not an
    // invocation.
    index += 1;
    while (index < tokens.length && !OPERATORS.has(stripQuotes(tokens[index] ?? ""))) index += 1;
  }
  return false;
}

/**
 * Inline session extension that blocks bash and powershell tool calls which
 * invoke sleep, steering agents onto the interruptible sleep tool. The block
 * flows back as an ordinary denied tool result naming the replacement, so the
 * agent reads it and corrects course inside the same run. No terminate hint:
 * terminating the batch ends the run before the agent can react, and the
 * session idles until the next user prompt replays the denial (rbowen's
 * 2026-12-28 stall report).
 */
export function createBashSleepGuardExtension(): InlineExtension {
  return {
    name: "bash-sleep-guard",
    builtin: true,
    replaceable: false,
    hidden: true,
    factory: (pi: ExtensionAPI) => {
      pi.on("tool_call", (event) => {
        if (event.toolName !== "bash" && event.toolName !== "powershell") return;
        const command = typeof event.input.command === "string" ? event.input.command : "";
        if (command === "" || !invokesSleep(command)) return;
        return { block: true, reason: SLEEP_BOUNCE_REASON };
      });
    },
  };
}
