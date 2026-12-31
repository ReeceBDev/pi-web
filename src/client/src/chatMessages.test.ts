import { describe, expect, it } from "vitest";
import { ASK_USER_ANSWERS_CUSTOM_TYPE, type AskUserOutcome } from "../../shared/apiTypes";
import { groupChatMessages } from "./chatGroups";
import { appendText, appendThinking, normalizeMessage, normalizeMessages, textMessage } from "./chatMessages";
import { applyTranscriptEvent, seedStreamingPartial } from "./chatTranscript";
import type { ChatLine } from "./components/shared";

const imageReference = { type: "image" as const, mediaId: "0123456789abcdef".repeat(4), mimeType: "image/png", byteSize: 3 };

it.each(["visible", "", undefined, 42])("preserves original text and optional string display text (%s)", (displayText) => {
  const display = typeof displayText === "string" ? { displayText } : {};
  expect(normalizeMessages([{ role: "assistant", content: [
    { type: "text", text: "original", displayText },
    { type: "thinking", thinking: "reasoning", displayText },
    { type: "thinking", text: "fallback reasoning", displayText },
  ] }])).toEqual([{ role: "assistant", parts: [
    { type: "text", text: "original", ...display },
    { type: "thinking", text: "reasoning", ...display },
    { type: "thinking", text: "fallback reasoning", ...display },
  ] }]);
  expect(normalizeMessages([{ role: "user", content: "original", displayText }])).toEqual([
    { role: "user", parts: [{ type: "text", text: "original", ...display }] },
  ]);
});

it("drops stale display overrides when original text resumes streaming", () => {
  expect(appendText([{ role: "assistant", parts: [{ type: "text", text: "original", displayText: "display" }] }], "assistant", " delta")).toEqual([
    { role: "assistant", parts: [{ type: "text", text: "original delta" }] },
  ]);
  expect(appendThinking([{ role: "assistant", parts: [{ type: "thinking", text: "original", displayText: "display" }] }], " delta")).toEqual([
    { role: "assistant", parts: [{ type: "thinking", text: "original delta" }] },
  ]);
});

const askUserOutcome: AskUserOutcome = {
  askId: "ask-1",
  reason: "submitted",
  askedAt: "2026-07-20T10:00:00.000Z",
  closedAt: "2026-07-20T10:05:00.000Z",
  questions: [
    {
      question: { id: "db", question: "Which database?", options: [{ value: "pg", label: "Postgres" }] },
      answered: true,
      values: ["pg"],
    },
    {
      question: { id: "cache", question: "Which cache?", options: [{ value: "redis", label: "Redis" }] },
      answered: false,
      values: [],
    },
  ],
  answeredCount: 1,
  unansweredIds: ["cache"],
  summary: "Answered 1 of 2; unanswered: cache",
};

const supersededAskUserOutcome: AskUserOutcome = {
  ...askUserOutcome,
  reason: "superseded",
  questions: askUserOutcome.questions.map((record) => ({ question: record.question, answered: false, values: [] })),
  answeredCount: 0,
  unansweredIds: ["db", "cache"],
  summary: "Answered 0 of 2; unanswered: db, cache",
};

describe("chat message normalization", () => {
  it("normalizes simple text messages and drops empty content", () => {
    expect(normalizeMessages([
      { role: "user", content: "hello" },
      { role: "assistant", content: "" },
      { role: "unknown", content: "system text" },
    ])).toEqual([
      textMessage("user", "hello"),
      textMessage("system", "system text"),
    ]);
  });

  it("preserves already-normalized chat lines", () => {
    const line = { role: "assistant" as const, parts: [{ type: "text" as const, text: "cached" }] };

    expect(normalizeMessage(line)).toEqual([line]);
    expect(normalizeMessages([{ role: "user", content: "raw" }, line])).toEqual([textMessage("user", "raw"), line]);
  });

  it("projects ask_user answer messages into visible read-only record parts", () => {
    const normalized = normalizeMessage({
      role: "custom",
      customType: ASK_USER_ANSWERS_CUSTOM_TYPE,
      content: "model-facing answer text",
      details: askUserOutcome,
    });
    const recordLine = { role: "system" as const, parts: [{ type: "askUserRecord" as const, outcome: askUserOutcome }] };

    expect(normalized).toEqual([recordLine]);
    expect(groupChatMessages(normalized)).toEqual([{ kind: "message", index: 0, message: recordLine }]);
  });

  it("falls back to model-facing text when an ask_user answer record is malformed", () => {
    expect(normalizeMessage({
      role: "custom",
      customType: ASK_USER_ANSWERS_CUSTOM_TYPE,
      content: "Answered 0 of 1; unanswered: db",
      details: { askId: "missing-the-rest" },
    })).toEqual([textMessage("system", "Answered 0 of 1; unanswered: db")]);
  });

  it("projects a superseded ask from the later ask_user tool result", () => {
    const normalized = normalizeMessages([
      { role: "assistant", content: [{ type: "toolCall", id: "ask-call", name: "ask_user", arguments: { questions: [] } }] },
      {
        role: "toolResult",
        toolCallId: "ask-call",
        toolName: "ask_user",
        content: [{ type: "text", text: "Posted a newer question set." }],
        details: { ask: { askId: "ask-2" }, superseded: supersededAskUserOutcome },
        isError: false,
      },
    ]);

    expect(normalized[1]).toEqual({ role: "tool", parts: [{ type: "askUserRecord", outcome: supersededAskUserOutcome }] });
    expect(groupChatMessages(normalized).map((group) => group.kind)).toEqual(["group", "message"]);
  });

  it("normalizes tool calls and tool results", () => {
    expect(normalizeMessage({ role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: { command: "npm test" } }] })).toEqual([
      { role: "assistant", parts: [{ type: "toolCall", toolName: "bash", summary: "npm test", args: { command: "npm test" } }] },
    ]);
    expect(normalizeMessage({ role: "toolResult", toolName: "bash", isError: true, content: [{ type: "text", text: "failed" }] })).toEqual([
      { role: "tool", parts: [{ type: "toolResult", toolName: "bash", text: "failed", content: [{ type: "text", text: "failed" }], isError: true }] },
    ]);
  });

  it("normalizes image content into image parts", () => {
    expect(normalizeMessage({ role: "user", content: [{ type: "text", text: "see this" }, { type: "image", mimeType: "image/png", data: "QUJD" }] })).toEqual([
      { role: "user", parts: [{ type: "text", text: "see this" }, { type: "image", mimeType: "image/png", data: "QUJD" }] },
    ]);
  });

  it("preserves references without copying base64 or server-supplied URLs", () => {
    const raw = { role: "user", entryId: "image-entry", content: [{ ...imageReference, data: "QUJD", url: "https://remote.test/not-the-proxy" }] };
    const normalized = normalizeMessages([raw]);
    expect(normalized).toEqual([{ role: "user", entryId: "image-entry", parts: [imageReference] }]);
    expect(normalizeMessages(normalized)).toEqual(normalized);
  });

  it.each([
    { mediaId: "A".repeat(64) }, { mediaId: "a".repeat(63) }, { mediaId: "a".repeat(65) },
    { mediaId: "../file.png" }, { mediaId: 42 }, { mediaId: null }, { mediaId: `${"a".repeat(64)}\n` },
    { mimeType: "text/html" }, { mimeType: "" }, { mimeType: null }, { mimeType: "image/png\n" },
    { byteSize: -1 }, { byteSize: 1.5 }, { byteSize: Infinity }, { byteSize: "3" }, { byteSize: undefined },
  ])("fails closed for a malformed image reference: %j", (invalid) => {
    expect(normalizeMessage({ role: "user", content: [{ ...imageReference, ...invalid, data: "QUJD" }] }))
      .toEqual([textMessage("user", "[image]")]);
  });

  it("also validates image references in already-shaped cached chat lines", () => {
    expect(normalizeMessage({ role: "user", entryId: "cached-image", parts: [{ ...imageReference, mediaId: "invalid", data: "QUJD" }] }))
      .toEqual([{ role: "user", entryId: "cached-image", parts: [{ type: "text", text: "[image]" }] }]);
  });

  it("does not reinterpret non-image parts as media references", () => {
    const normalized = normalizeMessages([{ role: "user", content: [{ ...imageReference, type: "text", text: "not an image" }] }]);
    expect(normalized).toEqual([textMessage("user", "not an image")]);
  });

  it("retains references through partial seeding, deltas and final-message reconciliation", () => {
    const partial = { role: "assistant", content: [imageReference, { type: "text", text: "first" }] };
    let live = seedStreamingPartial([], partial);
    live = applyTranscriptEvent(live, { type: "assistant.delta", text: " second" }) ?? live;
    expect(live).toEqual(normalizeMessages([{ ...partial, content: [imageReference, { type: "text", text: "first second" }] }]));
    const final = { ...partial, entryId: "final-image", content: [imageReference, { type: "text", text: "final" }] };
    live = applyTranscriptEvent(live, { type: "message.end", message: final }) ?? live;
    expect(live).toEqual(normalizeMessages([final]));
    expect(applyTranscriptEvent(live, { type: "message.end", message: final })).toEqual(live);
  });

  it("replaces optimistic inline images with authoritative references without loss", () => {
    const optimistic = normalizeMessages([{ role: "user", content: [{ type: "image", mimeType: "image/png", data: "QUJD" }] }]);
    const final = { role: "user", entryId: "saved-image", content: [imageReference] };
    expect(applyTranscriptEvent(optimistic, { type: "message.end", message: final })).toEqual(normalizeMessages([final]));
    expect(applyTranscriptEvent([], { type: "message.append", message: final })).toEqual(normalizeMessages([final]));
  });

  it("keeps tool reference images identical across history, tool.end and repeated final reconciliation", () => {
    const content = [{ type: "text", text: "image read" }, imageReference];
    const call = { role: "assistant", content: [{ type: "toolCall", id: "read-image", name: "read", arguments: { path: "image.png" } }] };
    const final = { role: "toolResult", toolCallId: "read-image", toolName: "read", content, isError: false };
    let live = applyTranscriptEvent([], { type: "tool.start", toolCallId: "read-image", toolName: "read", summary: "image.png", args: { path: "image.png" } }) ?? [];
    live = applyTranscriptEvent(live, { type: "tool.end", toolCallId: "read-image", toolName: "read", text: "image read", content, details: undefined, isError: false }) ?? live;
    const images = (lines: ChatLine[]) => lines.flatMap((line) => line.parts.filter((part) => part.type === "image"));
    expect(images(live)).toEqual(images(normalizeMessages([call, final])));
    expect(images(live)).toEqual([imageReference]);
    const finalized = applyTranscriptEvent(live, { type: "message.end", message: final }) ?? live;
    expect(images(finalized)).toEqual([imageReference]);
    expect(applyTranscriptEvent(finalized, { type: "message.end", message: final })).toEqual(finalized);
  });

  it("falls back to a placeholder for image content without data", () => {
    expect(normalizeMessage({ role: "user", content: [{ type: "image", mimeType: "image/png" }] })).toEqual([
      { role: "user", parts: [{ type: "text", text: "[image]" }] },
    ]);
  });

  it("carries the thinking level into assistant message metadata", () => {
    expect(normalizeMessage({ role: "assistant", content: [{ type: "text", text: "hi" }], provider: "openai", model: "gpt-4.1", timestamp: "2026-05-09T12:00:00.000Z", thinkingLevel: "max" })).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "hi" }], meta: { timestamp: "2026-05-09T12:00:00.000Z", model: { provider: "openai", id: "gpt-4.1" }, thinkingLevel: "max" } },
    ]);
  });

  it("shows assistant model errors as system chat messages", () => {
    expect(normalizeMessage({ role: "assistant", content: [], stopReason: "error", errorMessage: "429 rate limit", timestamp: "2026-05-09T12:00:00.000Z", provider: "openai", model: "gpt-4.1" })).toEqual([
      { role: "system", parts: [{ type: "text", text: "Model response failed: 429 rate limit" }], meta: { timestamp: "2026-05-09T12:00:00.000Z", model: { provider: "openai", id: "gpt-4.1" } } },
    ]);
  });

  it("keeps partial assistant content and adds a visible error line", () => {
    expect(normalizeMessage({ role: "assistant", content: [{ type: "text", text: "partial answer" }], stopReason: "error", errorMessage: "connection lost" })).toEqual([
      textMessage("assistant", "partial answer"),
      textMessage("system", "Model response failed: connection lost"),
    ]);
  });

  it("extracts skill invocation blocks into dedicated skill and user messages", () => {
    expect(normalizeMessage({ role: "user", content: "<skill name=\"playwright\" location=\"/skills/playwright\">\nUse browser\n</skill>\n\nNow test the UI" })).toEqual([
      { role: "user", parts: [{ type: "skillInvocation", name: "playwright", location: "/skills/playwright", content: "Use browser" }] },
      textMessage("user", "Now test the UI"),
    ]);
  });

  it("normalizes skill reads into skill chat lines", () => {
    expect(normalizeMessage({ role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: "/home/user/.agents/skills/playwright/SKILL.md" } }] })).toEqual([
      { role: "skill", parts: [{ type: "skillRead", name: "playwright", path: "/home/user/.agents/skills/playwright/SKILL.md" }] },
    ]);
  });

  it("pairs tool calls and results into execution cards when normalizing history", () => {
    expect(normalizeMessages([
      { role: "assistant", content: [{ type: "toolCall", id: "edit-1", name: "edit", arguments: { path: "src/app.ts", edits: [{ oldText: "old", newText: "new" }] } }] },
      { role: "toolResult", toolCallId: "edit-1", toolName: "edit", content: [{ type: "text", text: "ok" }], details: { diff: "-1 old\n+1 new" }, isError: false },
    ])).toEqual([
      {
        role: "tool",
        parts: [{
          type: "toolExecution",
          toolCallId: "edit-1",
          toolName: "edit",
          summary: "src/app.ts",
          args: { path: "src/app.ts", edits: [{ oldText: "old", newText: "new" }] },
          status: "success",
          resultText: "ok",
          content: [{ type: "text", text: "ok" }],
          details: { diff: "-1 old\n+1 new" },
        }],
      },
    ]);
  });

  it("formats bash execution records as bash chat lines", () => {
    expect(normalizeMessage({
      role: "bashExecution",
      command: "npm test",
      excludeFromContext: true,
      output: "ok",
      exitCode: 0,
      truncated: true,
      fullOutputPath: "/tmp/out.log",
    })).toEqual([
      textMessage("bash", "excluded from context\n\n$ npm test\n\nok\n\nexit 0\n\noutput truncated\n\nfull output: /tmp/out.log"),
    ]);
  });
});

describe("appendText", () => {
  it("appends to the previous same-role text message", () => {
    expect(appendText([textMessage("assistant", "hello")], "assistant", " world")).toEqual([
      textMessage("assistant", "hello world"),
    ]);
  });

  it("starts a new message when role does not match", () => {
    expect(appendText([textMessage("user", "hello")], "assistant", "hi")).toEqual([
      textMessage("user", "hello"),
      textMessage("assistant", "hi"),
    ]);
  });

  it("adds a text part to the previous same-role non-text message", () => {
    expect(appendText([{ role: "assistant", parts: [{ type: "thinking", text: "plan" }] }], "assistant", "answer")).toEqual([
      { role: "assistant", parts: [{ type: "thinking", text: "plan" }, { type: "text", text: "answer" }] },
    ]);
  });
});

describe("appendThinking", () => {
  it("appends thinking deltas to the previous assistant thinking part", () => {
    expect(appendThinking([{ role: "assistant", parts: [{ type: "thinking", text: "pla" }] }], "n")).toEqual([
      { role: "assistant", parts: [{ type: "thinking", text: "plan" }] },
    ]);
  });

  it("adds a thinking part to the previous assistant message", () => {
    expect(appendThinking([textMessage("assistant", "answer")], "plan")).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "answer" }, { type: "thinking", text: "plan" }] },
    ]);
  });
});

describe("reply_to_user chat rendering", () => {
  const replyCall = { type: "toolCall", id: "reply-1", name: "reply_to_user", arguments: { output: "plaintext", text: "5 + 5 is 10." } };
  const replyResult = { role: "toolResult", toolCallId: "reply-1", toolName: "reply_to_user", content: [{ type: "text", text: "Reply delivered." }], isError: false };

  it("renders the reply tool call as message text after any text in the same message and drops the result row", () => {
    expect(normalizeMessages([
      { role: "assistant", content: [{ type: "text", text: "Working on it." }, replyCall] },
      replyResult,
    ])).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "Working on it." }, { type: "text", text: "5 + 5 is 10." }] },
    ]);
  });

  it("renders the reply text as the whole message when the assistant wrote no text", () => {
    expect(normalizeMessages([
      { role: "assistant", content: [replyCall] },
      replyResult,
    ])).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "5 + 5 is 10." }] },
    ]);
  });

  it("renders an output-only reply that carries no summary (the vanished-reply case, session 01a2ba0e)", () => {
    expect(normalizeMessages([
      { role: "assistant", content: [{ ...replyCall, arguments: { output: "Yes — agents can access more than they should.", problems: "none", remaining: "Authorization is needed before applying the fence.", "things we missed": "none", "target audience": "senior lead architect dev" } }] },
      replyResult,
    ])).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "Yes — agents can access more than they should.\n\n**Remaining:**\n- Authorization is needed before applying the fence." }] },
    ]);
  });

  it("renders the output as its own section when both summary and output carry text (the four lost replies, session 01a2c9e1)", () => {
    expect(normalizeMessages([
      { role: "assistant", content: [{ ...replyCall, arguments: { output: "A long body the schema never asked for.", summary: "Short outcome." } }] },
      replyResult,
    ])).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "Short outcome.\n\n**output**\n- A long body the schema never asked for." }] },
    ]);
  });

  it("renders a key the schema never declared under its verbatim name", () => {
    expect(normalizeMessages([
      { role: "assistant", content: [{ ...replyCall, arguments: { summary: "Done.", notes: "kept for the record" } }] },
      replyResult,
    ])).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "Done.\n\n**notes**\n- kept for the record" }] },
    ]);
  });

  it("renders a non-string value as one JSON line", () => {
    expect(normalizeMessages([
      { role: "assistant", content: [{ ...replyCall, arguments: { summary: "Done.", counts: 3 } }] },
      replyResult,
    ])).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "Done.\n\n**counts**\n- 3" }] },
    ]);
  });

  it("drops a value that is only the bare plaintext prime token", () => {
    expect(normalizeMessages([
      { role: "assistant", content: [{ ...replyCall, arguments: { output: "plaintext", summary: "Shipped." } }] },
      replyResult,
    ])).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "Shipped." }] },
    ]);
  });

  it("renders the sections even when no body key carries text", () => {
    expect(normalizeMessages([
      { role: "assistant", content: [{ ...replyCall, arguments: { summary: "none", remaining: "One item." } }] },
      replyResult,
    ])).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "**Remaining:**\n- One item." }] },
    ]);
  });

  it("treats a none summary with an output body as the output body", () => {
    expect(normalizeMessages([
      { role: "assistant", content: [{ ...replyCall, arguments: { output: "The actual answer.", summary: "none" } }] },
      replyResult,
    ])).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "The actual answer." }] },
    ]);
  });

  it("skips a same-message reply that repeats the message's own text", () => {
    expect(normalizeMessages([
      { role: "assistant", content: [{ type: "text", text: "5 + 5 is 10." }, replyCall] },
      replyResult,
    ])).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "5 + 5 is 10." }] },
    ]);
  });

  it("skips a same-message reply that re-words the message's own text", () => {
    expect(normalizeMessages([
      { role: "assistant", content: [{ type: "text", text: "The gate holds every declared feature inside some `criterion`'s statement (normalized containment)." }, { ...replyCall, arguments: { output: "plaintext", text: "The gate holds every declared feature inside some criterion statement (normalized containment)." } }] },
      replyResult,
    ])).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "The gate holds every declared feature inside some `criterion`'s statement (normalized containment)." }] },
    ]);
  });

  it("still appends a same-message reply that is a different text", () => {
    expect(normalizeMessages([
      { role: "assistant", content: [{ type: "text", text: "Checked the registry store: it holds the digests." }, replyCall] },
      replyResult,
    ])).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "Checked the registry store: it holds the digests." }, { type: "text", text: "5 + 5 is 10." }] },
    ]);
  });

  it("folds a reply-only follow-up message into the preceding assistant text", () => {
    expect(normalizeMessages([
      { role: "assistant", content: [{ type: "text", text: "Working on it." }] },
      { role: "assistant", content: [replyCall] },
      replyResult,
    ])).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "Working on it.\n\n5 + 5 is 10." }] },
    ]);
  });

  it("skips the fold when the preceding text already ends with the reply", () => {
    expect(normalizeMessages([
      { role: "assistant", content: [{ type: "text", text: "Answer: 5 + 5 is 10." }] },
      { role: "assistant", content: [replyCall] },
      replyResult,
    ])).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "Answer: 5 + 5 is 10." }] },
    ]);
  });

  it("skips the fold when the reply re-words the preceding text", () => {
    expect(normalizeMessages([
      { role: "assistant", content: [{ type: "text", text: "The gate holds every declared feature inside some `criterion`'s statement (normalized containment)." }] },
      { role: "assistant", content: [{ ...replyCall, arguments: { output: "plaintext", text: "The gate holds every declared feature inside some criterion statement (normalized containment)." } }] },
      replyResult,
    ])).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "The gate holds every declared feature inside some `criterion`'s statement (normalized containment)." }] },
    ]);
  });

  it("keeps a failed reply result visible as an error card", () => {
    expect(normalizeMessages([
      { role: "assistant", content: [replyCall] },
      { ...replyResult, isError: true, content: [{ type: "text", text: "reply_to_user rejected: text was empty." }] },
    ])).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "5 + 5 is 10." }] },
      {
        role: "tool",
        parts: [{
          type: "toolResult",
          isError: true,
          text: "reply_to_user rejected: text was empty.",
          content: [{ type: "text", text: "reply_to_user rejected: text was empty." }],
          toolCallId: "reply-1",
          toolName: "reply_to_user",
        }],
      },
    ]);
  });

  it("renders the five-key reply schema as the composed chat message, dropping none lines", () => {
    const call = { type: "toolCall", id: "reply-2", name: "reply_to_user", arguments: { output: "plaintext", summary: "Done.", problems: "none", remaining: "- run tests\n\n- deploy", "things we missed": "none" } };
    expect(normalizeMessages([
      { role: "assistant", content: [call] },
      { ...replyResult, toolCallId: "reply-2" },
    ])).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "Done.\n\n**Remaining:**\n- run tests\n- deploy" }] },
    ]);
  });

  it("renders all three five-key sections when present", () => {
    const call = { type: "toolCall", id: "reply-3", name: "reply_to_user", arguments: { output: "plaintext", summary: "Shipped.", problems: "gateway cached the old bundle", remaining: "none", "things we missed": "the staging check" } };
    expect(normalizeMessages([
      { role: "assistant", content: [call] },
      { ...replyResult, toolCallId: "reply-3" },
    ])).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "Shipped.\n\n**Problems:**\n- gateway cached the old bundle\n\n**Things we missed:**\n- the staging check" }] },
    ]);
  });

  it("renders things_we_missed, the post-rename spelling of the missed section", () => {
    const call = { type: "toolCall", id: "reply-3b", name: "reply_to_user", arguments: { summary: "Shipped.", problems: "none", remaining: "none", things_we_missed: "the staging check", target_audience: "senior lead architect dev" } };
    expect(normalizeMessages([
      { role: "assistant", content: [call] },
      { ...replyResult, toolCallId: "reply-3b" },
    ])).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "Shipped.\n\n**Things we missed:**\n- the staging check" }] },
    ]);
  });

  it("folds a five-key follow-up into the preceding assistant text", () => {
    const call = { type: "toolCall", id: "reply-4", name: "reply_to_user", arguments: { output: "plaintext", summary: "Deployed.", problems: "none", remaining: "none", "things we missed": "none" } };
    expect(normalizeMessages([
      { role: "assistant", content: [{ type: "text", text: "Working on it." }] },
      { role: "assistant", content: [call] },
      { ...replyResult, toolCallId: "reply-4" },
    ])).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "Working on it.\n\nDeployed." }] },
    ]);
  });

  it("skips a same-message five-key reply whose composed text repeats the message's own text", () => {
    const call = { type: "toolCall", id: "reply-5", name: "reply_to_user", arguments: { output: "plaintext", summary: "5 + 5 is 10.", problems: "none", remaining: "none", "things we missed": "none" } };
    expect(normalizeMessages([
      { role: "assistant", content: [{ type: "text", text: "5 + 5 is 10." }, call] },
      { ...replyResult, toolCallId: "reply-5" },
    ])).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "5 + 5 is 10." }] },
    ]);
  });

  it("strips the plaintext prime from six-key reply arguments", () => {
    const primedCall = { type: "toolCall", id: "reply-6", name: "reply_to_user", arguments: {
      output: "plaintext",
      summary: "plaintext Deploy went green in four minutes.",
      problems: "plaintext none",
      remaining: "plaintext say the word and it lands.",
      "things we missed": "plaintext none",
      "target audience": "senior lead architect dev",
    } };
    const primedResult = { role: "toolResult", toolCallId: "reply-6", toolName: "reply_to_user", content: [{ type: "text", text: "Reply delivered." }], isError: false };
    expect(normalizeMessages([
      { role: "assistant", content: [primedCall] },
      primedResult,
    ])).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "Deploy went green in four minutes.\n\n**Remaining:**\n- say the word and it lands." }] },
    ]);
  });
});
