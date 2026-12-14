# DEPLOY 2026-12-11 — reply_to_user renders as the assistant chat message

rbowen's order of record (2026-12-11, "go"): the reply-plaintext extension's reply_to_user tool output must land in the pi-web chat itself — concatenated onto the end of the chat message when the model also wrote chat text, replacing it outright when the message text is empty. This drop-in repins pi-web.service past ee407e07db193fe2c17f9b128cef429061755802 to c589e36242389cab7577489ab2dbca6916cefed3.

## The change

Commit a7e91066 on fix/chat-scroll-fling-guard-tail (developed in the main checkout against e9b5d388, where the reply-plaintext extension work happened), cherry-picked clean onto the live 73cc1795 line as c589e362 on branch fix/reply-plaintext-chat-render (worktree /tmp/piweb-replyplaintext). Client-only: src/client/src/chatMessages.ts and src/client/src/chatTranscript.ts plus their tests. The server code at c589e362 is identical to the running ee407e07 server.

- normalizeContent renders a reply_to_user toolCall as message text, after any text the model wrote in the same message; when the message text is empty the reply text replaces it outright.
- normalizeMessage drops successful reply_to_user toolResult rows ("Reply delivered." noise); failures stay visible.
- mergeReplyFollowups folds a reply-only follow-up assistant message into the preceding assistant text on history reload, skipping the append when that text already ends with the reply (the enforcement-bounce repeat).
- chatTranscript live path: no running or finalized tool card for reply_to_user (tool.start suppressed; tool.end suppressed on success); failures still surface as cards.

## Verification

- Parent-commit reproduction check: building 73cc1795 in the clean worktree reproduced the served bundle index-CTLjSYwZ.js byte-exact, so the new bundle index-CDqzuSe2.js differs from live by the one commit only.
- Suite: 472 files / 5146 tests green before the change, +7 new tests for the reply rendering (both display cases, the fold, the dedupe, the error card); typecheck clean; pre-commit verify:staged green at a7e91066.
- Deployed: release staged at /home/rbowen/.local/share/pipeline-releases/gateway/c589e36242389cab7577489ab2dbca6916cefed3/ (rsync of dist/), drop-in 99zzzzzzzz-reply-plaintext-c589e362.conf, daemon-reload, restart pi-web.service only (pi-web-sessiond untouched). Pre-restart health check: journal showed only client-aborted stream warnings, Loki had no pi-web error streams. Post-restart: healthz 200, served SPA references assets/index-CDqzuSe2.js.
- End to end in the browser on http://localhost:8504: fresh non-sandboxed session 01a26305-e4e3-7152-8135-42e400dd0f1b (model zai/glm-5.3-flash), prompt "What is 5+5?" — the reply renders as an assistant chat bubble with no reply_to_user tool card and no "Reply delivered." row, live and after a reload. The raw transcript shows the model wrote the sentence as chat text AND repeated it through the tool call in one message, so the bubble shows the text twice — that is the concatenation rbowen specified taken literally; a dedupe for identical same-message repeats is a possible follow-up on his word.

## Notes and deviations from the handoff remit

- The handoff remit's deploy convention (clean-worktree build swapped into the installed package ~/.local/lib/node_modules/@jmfederico/pi-web) is superseded: since the relay-park-fix deploy the service runs sha-named gateway releases repinned by systemd drop-ins, and the last five deploys left the installed package untouched. This deploy follows the gateway model; the installed package still holds the 2026-11-30 build.
- The main checkout on fix/chat-scroll-fling-guard-tail still carries unrelated uncommitted WIP (sessionController.ts + its test, handoffs/DEPLOY-2026-11-23-invisible-sessions.md); none of it is in the deployed build (the build came from the clean worktree).
- Backup of the previously served client tree: /tmp/piweb-client-backup-1796957631.tgz.
- Revert: rm this drop-in → systemctl --user daemon-reload → restart pi-web.service (or repin 99zzzzz-relay-park-fix-ee407e07.conf).
