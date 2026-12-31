import { ASK_USER_ANSWERS_CUSTOM_TYPE } from "../../shared/apiTypes";
import { parseAskUserOutcome } from "./api/parsers";
import { isSessionMediaId } from "../../shared/sessionMedia";
import type { ChatLine, ChatPart, ToolExecutionPart, ToolPreview } from "./components/shared";

export function normalizeMessages(messages: unknown[]): ChatLine[] {
  return coalesceToolExecutions(mergeReplyFollowups(messages).flatMap(normalizeMessage)).filter((message) => message.parts.length > 0);
}

/**
 * Fold reply_to_user follow-up messages into the plain text the model wrote
 * just before them, so the reply reads as one chat message. When the model
 * answers only through reply_to_user (no preceding text), the call's text
 * simply becomes the message through normalizeContent. When the preceding
 * assistant text already ends with the reply text (the enforcement-bounce
 * repeat), the duplicate append is skipped and only the follow-up is dropped.
 */
function mergeReplyFollowups(messages: unknown[]): unknown[] {
  const result: unknown[] = [];
  for (const message of messages) {
    const replyText = replyOnlyAssistantText(message);
    if (replyText !== undefined) {
      const prev = result.at(-1);
      const prevPart = lastAssistantTextPart(prev);
      if (prevPart !== undefined) {
        const existing = prevPart.text;
        // The reply text is appended to the assistant message the reply_to_user tool
        // writes into; repeating the message's own text must not double it. A
        // re-worded repeat (markdown and notation cleaned up for the plain
        // channel) is the same reply said twice and must not double either.
        const merged = replyRepeatsChatText(existing, replyText) ? existing : `${existing}\n\n${replyText}`;
        result[result.length - 1] = replaceLastTextPart(prev, merged);
        continue;
      }
    }
    result.push(message);
  }
  return result;
}

/**
 * The reply text a reply_to_user call carries, composed losslessly: every key
 * the call wrote renders (rbowen 2026-12-31: "anything written anywhere named
 * anything, even invalid schema, should be plopped in"). The body is the first
 * non-empty of the legacy single "text" key, the designed "summary" and the
 * advisory "output" (session 01a2ba0e, 2026-12-28, carried its whole reply in
 * output); the body candidates that did not win render as sections under their
 * own names, so a call with both summary and output shows both instead of
 * dropping the detail (session 01a2c9e1, 2026-12-31, lost four replies that
 * way). problems/remaining/things_we_missed (either spelling) keep their bold
 * headers; any other key renders under its verbatim name; a non-string value
 * renders as one JSON line; target_audience (either spelling) is the one key
 * never rendered — it is the fixed audience directive the prompt dictates, not
 * model content. Empty and "none" values are the explicit empty, and a value
 * that is only the bare "plaintext" prime token is the empty marker too.
 */
function replyTextFromArgs(args: unknown): string | undefined {
  // The reply schema primes every text field with a leading "plaintext " token; strip it for display,
  // and treat the bare token (the docjay output=plaintext habit) as the explicit empty.
  const stripPrime = (value: string): string => value.replace(/^plaintext\s+/, "");
  const textOf = (value: unknown): string => {
    if (typeof value !== "string") return "";
    const text = stripPrime(value).trim();
    return text === "" || text.toLowerCase() === "none" || text === "plaintext" ? "" : text;
  };
  const bodySource = (["text", "summary", "output"] as const).find((key) => textOf(getString(args, key)) !== "");
  const body = bodySource === undefined ? "" : textOf(getString(args, bodySource));

  const section = (header: string, value: unknown): string[] => {
    const rawValue = typeof value === "string" ? stripPrime(value) : value == null ? "" : JSON.stringify(value);
    const raw = rawValue.trim() === "plaintext" ? "" : rawValue;
    const lines = raw.split("\n").map((line) => line.replace(/^[-*\s]+/, "").trim()).filter((line) => line !== "" && line.toLowerCase() !== "none");
    return lines.length > 0 ? ["", `**${header}**`, ...lines.map((line) => `- ${line}`)] : [];
  };

  const HEADERS: Record<string, string> = { problems: "Problems:", remaining: "Remaining:", things_we_missed: "Things we missed:", "things we missed": "Things we missed:" };
  const neverRender = new Set<string>([...(bodySource === undefined ? [] : [bodySource]), "target_audience", "target audience"]);

  const blocks: string[] = body === "" ? [] : [body];
  for (const key of Object.keys(isRecord(args) ? args : {})) {
    if (neverRender.has(key)) continue;
    blocks.push(...section(HEADERS[key] ?? key, getProperty(args, key)));
  }
  const text = blocks.join("\n").replace(/^\n+/, "");
  return text === "" ? undefined : text;
}

/** The reply text carried by an assistant message that answered only through reply_to_user, or undefined. */
function replyOnlyAssistantText(message: unknown): string | undefined {
  if (getString(message, "role") !== "assistant") return undefined;
  const content = getProperty(message, "content");
  if (!Array.isArray(content)) return undefined;
  let replyText: string | undefined;
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (getString(part, "type") === "text" && (getString(part, "text") ?? "").trim() !== "") return undefined;
    if (getString(part, "type") === "toolCall" && getString(part, "name") === "reply_to_user") {
      const text = replyTextFromArgs(getProperty(part, "arguments"));
      if (text !== undefined && text.trim() !== "") replyText = text;
    }
  }
  return replyText;
}

function lastAssistantTextPart(message: unknown): { type: "text"; text: string } | undefined {
  if (getString(message, "role") !== "assistant") return undefined;
  const content = getProperty(message, "content");
  if (!Array.isArray(content)) return undefined;
  for (let index = content.length - 1; index >= 0; index--) {
    const part: unknown = content[index];
    if (isRecord(part) && getString(part, "type") === "text") {
      const text = getString(part, "text");
      if (text !== undefined && text !== "") return { type: "text", text };
    }
  }
  return undefined;
}

function replaceLastTextPart(message: unknown, text: string): unknown {
  const rawContent = getProperty(message, "content");
  if (!Array.isArray(rawContent)) return message;
  const content: unknown[] = Array.from(rawContent);
  for (let index = content.length - 1; index >= 0; index--) {
    const part = content[index];
    if (isRecord(part) && getString(part, "type") === "text") {
      content[index] = { ...part, text };
      if (isRecord(message)) return { ...message, content };
      return message;
    }
  }
  return message;
}

export function textMessage(role: ChatLine["role"], text: string): ChatLine {
  return { role, parts: [{ type: "text", text }] };
}

export function withMessageMeta(line: ChatLine, rawMessage: unknown): ChatLine {
  const meta = normalizeMeta(rawMessage);
  const entryId = getString(rawMessage, "entryId");
  if (meta === undefined && (entryId === undefined || entryId === "")) return line;
  return {
    ...line,
    ...(meta === undefined ? {} : { meta }),
    ...(entryId === undefined || entryId === "" ? {} : { entryId }),
  };
}

export function appendText(messages: ChatLine[], role: ChatLine["role"], text: string): ChatLine[] {
  if (text === "") return messages;
  const last = messages.at(-1);
  const lastPart = last?.parts.at(-1);
  if (last?.role === role && lastPart?.type === "text") {
    return [
      ...messages.slice(0, -1),
      { ...last, parts: [...last.parts.slice(0, -1), { type: "text", text: lastPart.text + text }] },
    ];
  }
  if (last?.role === role) return [...messages.slice(0, -1), { ...last, parts: [...last.parts, { type: "text", text }] }];
  return [...messages, textMessage(role, text)];
}

export function appendThinking(messages: ChatLine[], text: string): ChatLine[] {
  if (text === "") return messages;
  const last = messages.at(-1);
  const lastPart = last?.parts.at(-1);
  if (last?.role === "assistant" && lastPart?.type === "thinking") {
    return [
      ...messages.slice(0, -1),
      { ...last, parts: [...last.parts.slice(0, -1), { type: "thinking", text: lastPart.text + text }] },
    ];
  }
  if (last?.role === "assistant") return [...messages.slice(0, -1), { ...last, parts: [...last.parts, { type: "thinking", text }] }];
  return [...messages, { role: "assistant", parts: [{ type: "thinking", text }] }];
}

export function normalizeMessage(message: unknown): ChatLine[] {
  // A successful reply_to_user result says only "Reply delivered."; its text
  // already renders as the assistant's chat message, so the row is noise.
  // Failures stay visible.
  if (getString(message, "role") === "toolResult"
    && getString(message, "toolName") === "reply_to_user"
    && getBoolean(message, "isError") !== true) {
    return [];
  }
  if (isChatLine(message)) {
    if (!message.parts.some((part) => getString(part, "type") === "image")) return [message];
    return [{ ...message, parts: message.parts.flatMap((part) => getString(part, "type") === "image" ? normalizeImage(part) : [part]) }];
  }
  if (getString(message, "role") === "bashExecution") return [withMessageMeta(normalizeBashExecution(message), message)];
  const rawRole = getString(message, "role");
  const role = normalizeRole(rawRole);
  const contentParts = normalizeContent(getProperty(message, "content"), message);
  const supersededRecord = rawRole === "toolResult"
    ? askUserRecordFromToolDetails(getString(message, "toolName") ?? "", getProperty(message, "details"))
    : undefined;
  const parts = supersededRecord === undefined ? contentParts : [...contentParts, supersededRecord];
  const skillLines = role === "user" ? normalizeSkillInvocation(parts) : undefined;
  if (skillLines !== undefined) return skillLines.map((line) => withMessageMeta(line, message));
  const source = normalizeSource(message);
  if (role === "tool") return [withMessageMeta({ role, parts, ...(source === undefined ? {} : { source }) }, message)];

  const visible = parts.filter((part) => part.type !== "empty");
  const displayRole = role === "assistant" && visible.length > 0 && visible.every((part) => part.type === "skillRead") ? "skill" : role;
  const lines = visible.length > 0 ? [withMessageMeta({ role: displayRole, parts: visible, ...(source === undefined ? {} : { source }) }, message)] : [];
  const errorLine = assistantErrorLine(message);
  return errorLine === undefined ? lines : [...lines, withMessageMeta(errorLine, message)];
}

function assistantErrorLine(message: unknown): ChatLine | undefined {
  if (getString(message, "role") !== "assistant" || getString(message, "stopReason") !== "error") return undefined;
  const errorMessage = getString(message, "errorMessage")?.trim();
  const detail = errorMessage === undefined || errorMessage === "" ? "The model returned an error." : errorMessage;
  return textMessage("system", `Model response failed: ${detail}`);
}

function isChatLine(message: unknown): message is ChatLine {
  const role = getString(message, "role");
  return (role === "user" || role === "assistant" || role === "tool" || role === "system" || role === "bash" || role === "skill")
    && Array.isArray(getProperty(message, "parts"));
}

function normalizeSkillInvocation(parts: ChatPart[]): ChatLine[] | undefined {
  if (parts.length !== 1 || parts[0]?.type !== "text") return undefined;
  const skill = parseSkillBlock(parts[0].text);
  if (skill === undefined) return undefined;
  return [
    { role: "user", parts: [{ type: "skillInvocation", name: skill.name, location: skill.location, content: skill.content }] },
    ...(skill.userMessage === undefined ? [] : [{ role: "user" as const, parts: [{ type: "text" as const, text: skill.userMessage }] }]),
  ];
}

function parseSkillBlock(text: string): { name: string; location: string; content: string; userMessage?: string } | undefined {
  const match = /^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/.exec(text);
  if (match === null) return undefined;
  const userMessage = match[4]?.trim();
  return {
    name: match[1] ?? "skill",
    location: match[2] ?? "",
    content: match[3] ?? "",
    ...(userMessage === undefined || userMessage === "" ? {} : { userMessage }),
  };
}

function normalizeSource(message: unknown): ChatLine["source"] | undefined {
  const source = getString(message, "source");
  if (source === "compaction" || source === "branch_summary") return source;
  return undefined;
}

function normalizeMeta(message: unknown): ChatLine["meta"] | undefined {
  const timestamp = normalizeTimestamp(getProperty(message, "timestamp"));
  const model = normalizeModel(message);
  const thinkingLevel = getString(message, "thinkingLevel");
  if (timestamp === undefined && model === undefined && (thinkingLevel === undefined || thinkingLevel === "")) return undefined;
  return {
    ...(timestamp === undefined ? {} : { timestamp }),
    ...(model === undefined ? {} : { model }),
    ...(thinkingLevel === undefined || thinkingLevel === "" ? {} : { thinkingLevel }),
  };
}

function normalizeTimestamp(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value !== "string" || value === "") return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function normalizeModel(message: unknown): NonNullable<ChatLine["meta"]>["model"] | undefined {
  if (getString(message, "role") !== "assistant") return undefined;
  const provider = getString(message, "provider");
  const id = getString(message, "model");
  const responseId = getString(message, "responseModel");
  if ((provider === undefined || provider === "") && (id === undefined || id === "") && (responseId === undefined || responseId === "")) return undefined;
  return {
    ...(provider === undefined || provider === "" ? {} : { provider }),
    ...(id === undefined || id === "" ? {} : { id }),
    ...(responseId === undefined || responseId === "" ? {} : { responseId }),
  };
}

function normalizeBashExecution(message: unknown): ChatLine {
  const command = getString(message, "command") ?? "";
  const lines = getBoolean(message, "excludeFromContext") === true ? ["excluded from context", "", `$ ${command}`] : [`$ ${command}`];
  const output = getProperty(message, "output");
  if (output != null) lines.push("", stringifyPrimitive(output));
  const exitCode = getProperty(message, "exitCode");
  if (exitCode != null) lines.push("", `exit ${stringifyPrimitive(exitCode)}`);
  if (getBoolean(message, "cancelled") === true) lines.push("", "cancelled");
  if (getBoolean(message, "truncated") === true) lines.push("", "output truncated");
  const fullOutputPath = getString(message, "fullOutputPath");
  if (fullOutputPath !== undefined && fullOutputPath !== "") lines.push("", `full output: ${fullOutputPath}`);
  return { role: "bash", parts: [{ type: "text", text: lines.join("\n") }] };
}

function normalizeRole(role: unknown): ChatLine["role"] {
  if (role === "assistant") return "assistant";
  if (role === "user") return "user";
  if (role === "toolResult") return "tool";
  return "system";
}

function normalizeContent(content: unknown, message: unknown): ChatPart[] {
  const askUserRecord = askUserRecordPart(message);
  if (askUserRecord !== undefined) return [askUserRecord];
  if (typeof content === "string") {
    const displayText = getString(message, "displayText");
    return content !== "" ? [{ type: "text", text: content, ...(displayText === undefined ? {} : { displayText }) }] : [];
  }
  if (!Array.isArray(content)) return objectFallback(content);

  let emittedText = "";
  return content.flatMap((part): ChatPart[] => {
    const type = getString(part, "type");
    const text = getString(part, "text");
    const displayText = getString(part, "displayText");
    const display = displayText === undefined ? {} : { displayText };
    if (type === "text") {
      if (text !== undefined && text !== "") emittedText += text;
      return text !== undefined && text !== "" ? [{ type: "text", text, ...display }] : [];
    }
    if (type === "thinking") {
      const thinking = getString(part, "thinking") ?? text;
      return thinking !== undefined && thinking !== "" ? [{ type: "thinking", text: thinking, ...display }] : [];
    }
    if (type === "toolCall") {
      const toolName = getString(part, "name") ?? "tool";
      const args = getProperty(part, "arguments");
      const toolCallId = getString(part, "id");
      const skillRead = toolName === "read" ? parseSkillReadPath(getString(args, "path")) : undefined;
      if (skillRead !== undefined) return [{ type: "skillRead", ...skillRead, ...(toolCallId === undefined ? {} : { toolCallId }) }];
      // The reply tool's text IS the chat message: render it as message text
      // (after any text the model wrote in the same message; when the message
      // text is empty this replaces it outright) instead of a tool card.
      if (toolName === "reply_to_user") {
        const replyText = replyTextFromArgs(args);
        // The bounce nudge makes the model re-deliver its chat sentence through
        // the tool; repeating the message's own text must not double it.
        if (replyText !== undefined && replyText !== "") {
          if (replyRepeatsChatText(emittedText, replyText)) return [];
          return [{ type: "text", text: replyText }];
        }
      }
      return [{ type: "toolCall", ...(toolCallId === undefined ? {} : { toolCallId }), toolName, summary: summarizeArgs(args), ...(args === undefined ? {} : { args }) }];
    }
    if (type === "image") return normalizeImage(part);
    return objectFallback(part);
  }).map((part) => part.type === "text" && getString(message, "role") === "toolResult"
    ? toolResultPartFromText(part.text, message)
    : part);
}

function normalizeImage(part: unknown): ChatPart[] {
  const mimeType = getString(part, "mimeType");
  const mediaId = getProperty(part, "mediaId");
  if (mediaId !== undefined) {
    const byteSize = getNumber(part, "byteSize");
    if (isSessionMediaId(mediaId)
      && mimeType !== undefined && /^image\/[a-z0-9][a-z0-9.+-]*$/iu.test(mimeType)
      && byteSize !== undefined && Number.isSafeInteger(byteSize) && byteSize >= 0) {
      return [{ type: "image", mediaId, mimeType, byteSize }];
    }
  } else {
    const data = getString(part, "data");
    if (data !== undefined && data !== "" && mimeType !== undefined && mimeType !== "") return [{ type: "image", mimeType, data }];
  }
  return [{ type: "text", text: "[image]" }];
}

function askUserRecordPart(message: unknown): Extract<ChatPart, { type: "askUserRecord" }> | undefined {
  if (getString(message, "role") !== "custom" || getString(message, "customType") !== ASK_USER_ANSWERS_CUSTOM_TYPE) return undefined;
  return parsedAskUserRecord(getProperty(message, "details"));
}

/** Project the superseded ask carried by an `ask_user` tool result, if any. */
export function askUserRecordFromToolDetails(toolName: string, details: unknown): Extract<ChatPart, { type: "askUserRecord" }> | undefined {
  if (toolName !== "ask_user") return undefined;
  return parsedAskUserRecord(getProperty(details, "superseded"));
}

function parsedAskUserRecord(value: unknown): Extract<ChatPart, { type: "askUserRecord" }> | undefined {
  try {
    return { type: "askUserRecord", outcome: parseAskUserOutcome(value) };
  } catch {
    // A malformed legacy/session entry must not make the whole transcript fail.
    // Fall back to its model-facing text through the ordinary normalizer.
    return undefined;
  }
}

function toolResultPartFromText(text: string, message: unknown): Extract<ChatPart, { type: "toolResult" }> {
  const toolCallId = getString(message, "toolCallId");
  const content = getProperty(message, "content");
  const details = getProperty(message, "details");
  return {
    type: "toolResult",
    ...(toolCallId === undefined ? {} : { toolCallId }),
    toolName: getString(message, "toolName") ?? "tool",
    text,
    ...(content === undefined ? {} : { content }),
    ...(details === undefined ? {} : { details }),
    isError: getBoolean(message, "isError") === true,
  };
}

function parseSkillReadPath(path: string | undefined): { name: string; path: string } | undefined {
  if (path === undefined || path === "") return undefined;
  const normalized = path.replace(/\\/g, "/");
  if (!normalized.endsWith("/SKILL.md") && normalized !== "SKILL.md") return undefined;
  const name = normalized.split("/").at(-2);
  if (name === undefined || name === "") return undefined;
  return { name, path };
}

function coalesceToolExecutions(lines: ChatLine[]): ChatLine[] {
  const result: ChatLine[] = [];
  const pendingTools = new Map<string, { lineIndex: number; partIndex: number }>();

  for (const line of lines) {
    let passthroughParts: ChatPart[] = [];
    const metadata = {
      ...(line.entryId === undefined ? {} : { entryId: line.entryId }),
      ...(line.source === undefined ? {} : { source: line.source }),
      ...(line.meta === undefined ? {} : { meta: line.meta }),
    };
    const flushPassthrough = () => {
      if (passthroughParts.length === 0) return;
      result.push({ role: line.role, parts: passthroughParts, ...metadata });
      passthroughParts = [];
    };

    for (const part of line.parts) {
      if (part.type === "toolCall") {
        flushPassthrough();
        const execution = toolExecutionFromCall(part);
        const lineIndex = result.length;
        result.push({ role: "tool", parts: [execution], ...metadata });
        if (execution.toolCallId !== undefined) pendingTools.set(execution.toolCallId, { lineIndex, partIndex: 0 });
        continue;
      }

      if (part.type === "toolResult") {
        const target = part.toolCallId === undefined ? undefined : pendingTools.get(part.toolCallId);
        if (target !== undefined && mergeToolResultInto(result, target, part)) {
          pendingTools.delete(part.toolCallId ?? "");
          continue;
        }
      }

      passthroughParts.push(part);
    }

    flushPassthrough();
  }

  return result;
}

function toolExecutionFromCall(part: Extract<ChatPart, { type: "toolCall" }>): ToolExecutionPart {
  return {
    type: "toolExecution",
    ...(part.toolCallId === undefined ? {} : { toolCallId: part.toolCallId }),
    toolName: part.toolName,
    summary: part.summary,
    ...(part.args === undefined ? {} : { args: part.args }),
    status: "pending",
  };
}

function mergeToolResultInto(lines: ChatLine[], target: { lineIndex: number; partIndex: number }, result: Extract<ChatPart, { type: "toolResult" }>): boolean {
  const line = lines[target.lineIndex];
  const current = line?.parts[target.partIndex];
  if (line === undefined || current?.type !== "toolExecution") return false;
  const preview = previewFromDetails(result.details) ?? current.preview;
  const next: ToolExecutionPart = {
    ...current,
    status: result.isError ? "error" : "success",
    resultText: result.text,
    ...(result.content === undefined ? {} : { content: result.content }),
    ...(result.details === undefined ? {} : { details: result.details }),
    ...(preview === undefined ? {} : { preview }),
  };
  lines[target.lineIndex] = { ...line, parts: [...line.parts.slice(0, target.partIndex), next, ...line.parts.slice(target.partIndex + 1)] };
  return true;
}

export function previewFromDetails(details: unknown): ToolPreview | undefined {
  const preview = getProperty(details, "preview");
  if (!isRecord(preview)) return undefined;
  const diff = getString(preview, "diff");
  const error = getString(preview, "error");
  const firstChangedLine = getNumber(preview, "firstChangedLine");
  if (diff === undefined && error === undefined && firstChangedLine === undefined) return undefined;
  return {
    ...(diff === undefined ? {} : { diff }),
    ...(error === undefined ? {} : { error }),
    ...(firstChangedLine === undefined ? {} : { firstChangedLine }),
  };
}

function objectFallback(value: unknown): ChatPart[] {
  if (value == null) return [];
  if (typeof value === "object") return [{ type: "text", text: summarizeArgs(value) }];
  return [{ type: "text", text: stringifyPrimitive(value) }];
}

export function summarizeArgs(args: unknown): string {
  if (!isRecord(args)) return stringifyPrimitive(args);
  const command = getString(args, "command");
  if (command !== undefined) return command;
  const path = getString(args, "path");
  if (path !== undefined) return path;
  if (typeof args["oldText"] === "string" && typeof args["newText"] === "string") return "edit text replacement";
  const edits = args["edits"];
  if (Array.isArray(edits)) return `${String(edits.length)} edit${edits.length === 1 ? "" : "s"}`;
  const entries = Object.entries(args).filter(([, value]) => value != null).slice(0, 3);
  return entries.map(([key, value]) => `${key}: ${shortValue(value)}`).join(" · ");
}

function shortValue(value: unknown): string {
  if (typeof value === "string") return value.length > 80 ? `${value.slice(0, 77)}…` : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `${String(value.length)} item${value.length === 1 ? "" : "s"}`;
  if (typeof value === "object" && value !== null) return "object";
  return "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function getProperty(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function getString(value: unknown, key: string): string | undefined {
  const property = getProperty(value, key);
  return typeof property === "string" ? property : undefined;
}

function getBoolean(value: unknown, key: string): boolean | undefined {
  const property = getProperty(value, key);
  return typeof property === "boolean" ? property : undefined;
}

function getNumber(value: unknown, key: string): number | undefined {
  const property = getProperty(value, key);
  return typeof property === "number" && Number.isFinite(property) ? property : undefined;
}

/**
 * True when replyText is the message's own text said again: an exact tail
 * repeat (the enforcement bounce) or a re-worded repeat (the model cleaned up
 * markdown and notation before sending the reply through the tool). Either
 * way one copy must render, and the already-emitted chat text is the one that
 * stays.
 */
function replyRepeatsChatText(chatText: string, replyText: string): boolean {
  const reply = replyText.trim();
  if (reply === "" || chatText.trim() === "") return false;

  if (chatText.trimEnd().endsWith(reply)) return true;

  return isNearDuplicate(chatText, replyText);
}

/**
 * Near-duplicate by word-set overlap: markdown and notation differences
 * (backticks, arrows, subset signs) survive the exact-suffix check, so the
 * comparison runs on words with punctuation stripped; two tellings of the
 * same reply share most of their words, two different texts do not.
 */
function isNearDuplicate(chatText: string, replyText: string): boolean {
  const chatWords = words(chatText);
  const replyWords = words(replyText);
  if (chatWords.length === 0 || replyWords.length === 0) return false;

  // A length gap of half or more is a different text; the set work is not worth it.
  if (Math.min(chatWords.length, replyWords.length) * 2 < Math.max(chatWords.length, replyWords.length)) return false;

  const chatSet = new Set(chatWords);
  const replySet = new Set(replyWords);
  let shared = 0;
  for (const word of chatSet) if (replySet.has(word)) shared += 1;

  return shared / Math.max(chatSet.size, replySet.size) >= 0.7;
}

/** Lowercase words with punctuation and notation stripped. */
function words(text: string): string[] {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ").filter((word) => word !== "");
}

function stringifyPrimitive(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  return "";
}
