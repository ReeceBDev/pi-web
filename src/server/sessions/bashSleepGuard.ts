import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";

/**
 * Bounce text returned when a wait is blocked. It names the push-based wake
 * sources so the model can correct course in one step instead of retrying.
 */
const SLEEP_BOUNCE_REASON = "Waiting by sleeping is banned in this harness. End your turn and let the wake arrive: register_wait for CI or a deploy, yield_to_subsessions for child sessions, await_pipeline for pipeline runs. To wait for a service that is booting, use a bounded readiness check: curl --retry 10 --retry-delay 1 --retry-connrefused --max-time 5. Do not retry the wait another way.";

/** Words that may precede the command word: wrappers and shell keywords. */
const PREFIXES = new Set(["timeout", "nohup", "stdbuf", "env", "sudo", "nice", "setsid", "script", "watch", "xargs", "strace", "time", "busybox", "bash", "sh", "dash", "zsh", "powershell", "pwsh", "do", "then", "else", "elif", "if", "while", "until", "{", "!"]);

/** Shells whose `-c`/`-Command` argument is a nested script worth re-scanning. */
const SHELLS = new Set(["bash", "sh", "dash", "zsh", "powershell", "pwsh"]);

/** The banned commands, matched on basename, case-insensitive (`Start-Sleep` covers PowerShell). */
const SLEEP_COMMANDS = new Set(["sleep", "start-sleep"]);

/** One lexical piece: a comment, a quoted run, an escape, an operator, blank space, or plain text. */
const LEXEME = /(?<![^\s;&|()])#[^\n]*|'([^']*)'?|"((?:\\[\s\S]|[^"\\])*)"?|\\([\s\S])|([;&|()`\n])|(\s)|([^'"\\;&|()`\s]+)/g;

/** A heredoc: the rest of its opening line, then the body up to the delimiter. */
const HEREDOC = /^(.*?)(?<!<)<<-?[ \t]*(["']?)(\w+)\2(.*)\n([\s\S]*?)^[ \t]*\3$/gm;

const SHELL_MENTION = /\b(?:bash|sh|dash|zsh|pwsh|powershell)\b/;

/** Drop heredoc bodies, which are data, unless a shell reads them as its script. */
function stripHeredocs(command: string): string {
  return command.replace(HEREDOC, (_match, before: string, _quote: string, _delimiter: string, after: string, body: string) =>
    SHELL_MENTION.test(before) ? `${before}${after}\n${body}` : `${before}${after}`);
}

/**
 * Split a script into simple commands, each a list of words. Operators inside
 * quotes stay part of their word; command substitutions inside double quotes
 * are returned as further scripts to scan.
 */
function parse(script: string): { commands: string[][]; substitutions: string[] } {
  const commands: string[][] = [];
  const substitutions: string[] = [];
  let words: string[] = [];
  let word: string | undefined;

  const endWord = () => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };

  for (const match of script.matchAll(LEXEME)) {
    const [, single, double, escaped, operator, space, plain] = match;

    if (double !== undefined) substitutions.push(...Array.from(double.matchAll(/\$\(([^)]*)|`([^`]*)/g), (found) => found[1] ?? found[2] ?? ""));

    if (operator !== undefined) endCommand();
    else if (space !== undefined) endWord();
    else {
      const text = single ?? double ?? (escaped === "\n" ? undefined : escaped) ?? plain;
      if (text !== undefined) word = (word ?? "") + text;
    }
  }
  endCommand();

  return { commands, substitutions };
}

function basename(word: string): string {
  return (word.split("/").pop() ?? word).toLowerCase();
}

/** Flags, durations and assignments never occupy the command word. */
function isSkippable(word: string): boolean {
  return (word.startsWith("-") && word !== "-") || /^[0-9.]+[smhd]?$/.test(word) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);
}

/** The script handed to a shell by `-c`, `-lc`, `-Command` or `/c`, if any. */
function nestedScript(args: string[]): string | undefined {
  const flag = args.findIndex((arg) => /^(?:-[a-z]*c|-command|\/c)$/i.test(arg));

  return flag === -1 ? undefined : args[flag + 1];
}

function commandSleeps(words: string[]): boolean {
  for (const [index, word] of words.entries()) {
    const base = basename(word);
    const args = words.slice(index + 1);

    if (SLEEP_COMMANDS.has(base)) return true;
    if (base === "eval") return invokesSleep(args.join(" "));

    if (SHELLS.has(base)) {
      const script = nestedScript(args);
      if (script !== undefined) return invokesSleep(script);
    }

    // A real command word: the rest are its arguments, not invocations.
    if (!PREFIXES.has(base) && !isSkippable(word)) return false;
  }

  return false;
}

/**
 * True when the command line actually invokes `sleep` (or PowerShell's
 * `Start-Sleep`), either as the first command, after a shell operator or
 * keyword, or behind common wrappers such as `timeout 10` or `bash -c`.
 *
 * The scan is deliberately a command-position walk, not a substring search: an
 * argument that merely mentions sleep (`echo sleep`, `grep "a|sleep"`) is not
 * an invocation and must pass. It catches the habit, not deliberate evasion.
 */
export function invokesSleep(command: string): boolean {
  const { commands, substitutions } = parse(stripHeredocs(command));

  return commands.some(commandSleeps) || substitutions.some(invokesSleep);
}

/**
 * Inline session extension that blocks bash and powershell tool calls which
 * invoke sleep, and timed browser waits, steering agents onto ending their turn. The block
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
        // Waiting for page text stays allowed; only a bare timed wait is a sleep.
        if (event.toolName === "browser_wait_for" && event.input["time"] !== undefined) return { block: true, reason: SLEEP_BOUNCE_REASON };

        if (event.toolName !== "bash" && event.toolName !== "powershell") return;
        const command = typeof event.input.command === "string" ? event.input.command : "";
        if (command === "" || !invokesSleep(command)) return;
        return { block: true, reason: SLEEP_BOUNCE_REASON };
      });
    },
  };
}
