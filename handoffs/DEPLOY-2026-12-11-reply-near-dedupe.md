# DEPLOY 2026-12-11 — reply_to_user near-dedupe of the re-worded repeat

Follow-up to DEPLOY-2026-12-11-reply-dedupe.md. Live evidence rbowen supplied (2026-12-11 ~19:13 UTC, the ATDD criteria-goal chat): the model wrote its answer as chat text AND re-delivered it through the reply_to_user call in the same message, re-worded for the plain channel — backticks stripped, `→` written as `-to-`, `⊆` as `-inside-`. The deployed exact-suffix check (`emittedText.trimEnd().endsWith(replyText.trim())`) misses every such re-wording, so the user read the same reply twice. Second order of record the same evening: add `verbosity: minimal` to the tool's output contract, and instruct the model not to write any chat output at all.

## The client change (this deploy)

Commit b8840e79bb1bd4b0241562e402b9fe3a4b041cb8 on fix/reply-plaintext-chat-render (worktree /tmp/piweb-replyplaintext), cherry-picked clean onto fix/chat-scroll-fling-guard-tail as 3b8169f0. Client-only: src/client/src/chatMessages.ts plus its test; server code identical to the running bb7d692f.

- New `replyRepeatsChatText(chatText, replyText)`: true when the reply is an exact tail repeat (the old rule, unchanged behaviour) or a near-duplicate. Both the same-message path (normalizeContent drops the reply part, chat text renders once) and the cross-message fold (mergeReplyFollowups skips the append) now go through it.
- New `isNearDuplicate`: lowercase words with punctuation and notation stripped, Jaccard word-set overlap >= 0.7, with a cheap length gate (min*2 < max is a different text). The example's two copies share ~97% of their words, so they collapse; genuinely different texts after scratch chat notes stay well under the threshold and still concatenate per the chat-render spec.

## Verification

- New tests "skips a same-message reply that re-words the message's own text", "skips the fold when the reply re-words the preceding text", "still appends a same-message reply that is a different text"; chatMessages.test.ts 56/56 green on both branches; committing leg's pre-commit hook staged suite 583/583 green.
- Parent-commit build (99b93fac, docs-only delta from live bb7d692f) reproduced the served bundle byte-exact: index-BRh0qhSZ.js, sha256 952a03d25fad5119f506055d802321b68314b962349249bfa57274329296c18e, equal to the served asset before this deploy. The new build's bundle therefore differs by this commit only: index-BxyBAFmm.js, sha256 2e9ad79e2a9ce686f30110fcf1be79017ceb0e4f504fdf9e078aaa540e532772.
- Deployed: release staged at /home/rbowen/.local/share/pipeline-releases/gateway/b8840e79bb1bd4b0241562e402b9fe3a4b041cb8/ (rsync of dist/), drop-in 99zzzzzzzzzz-reply-near-dedupe-b8840e79.conf, daemon-reload, restart pi-web.service 2026-12-11 19:19 UTC (pi-web-sessiond untouched, no installed-package update).
- Live checks: pi-web.service active; SPA at http://localhost:8504 references assets/index-BxyBAFmm.js; that asset answers 200 (994,753 bytes) and carries the dedupe threshold literal `>=.7`; served sha256 equals the built sha256 (byte-exact).
- Pushed to origin (github.com:ReeceBDev/pi-web): fix/reply-plaintext-chat-render bb7d692f..b8840e79 + docs, fix/chat-scroll-fling-guard-tail 5738bf40..3b8169f0.

## The instruction change (not a pi-web deploy)

/home/rbowen/.pi/agent/extensions/reply-plaintext.ts, live for every session that starts after 2026-12-11 ~19:15 UTC (extensions load at session start; running sessions keep the old schema; no service restart involved):

- Tool description and the text parameter's schema description now say: do not write the reply as plain assistant text before the call — a chat copy plus the tool call renders the reply twice.
- New required parameter `verbosity` locked to the literal "minimal" (description "Verbosity. Always exactly \"minimal\".") — the same ride-in-the-schema trick as output=plaintext, re-sent to the model on every request so it cannot wash out. The tool description, promptGuidelines bullet, system-prompt snippet bullet, and the enforcement-bounce message all name both literals now.
- Honest limit recorded up front: the verbosity literal is a per-request reminder, not a gate — the model can declare minimal and still ramble. If rambles persist, the mechanical escalation is the extension's existing one-bounce-per-run machinery keyed on a length threshold; that needs rbowen to choose the threshold, so it is not built.

## Notes

- Deploy mistake, fixed live and of record: the first rsync wrote the dist CONTENTS into the release root (`<release>/server/...`) instead of `<release>/dist/server/...`, so the drop-in's ExecStart found no module and pi-web crash-looped (4 restarts, roughly 19:18:10–19:18:40 UTC, no traffic served). Fixed by moving the staged files under dist/ and restarting; the service has been active since. Nothing else was touched.
- Revert: rm the drop-in -> systemctl --user daemon-reload -> restart pi-web.service (or repin 99zzzzzzzzz-reply-dedupe-bb7d692f.conf).
