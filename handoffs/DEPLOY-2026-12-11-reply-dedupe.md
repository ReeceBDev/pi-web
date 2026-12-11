# DEPLOY 2026-12-11 — reply_to_user dedupe of the same-message repeat

Follow-up to DEPLOY-2026-12-11-reply-plaintext-chat-render.md, whose browser verification exposed the defect this deploy fixes: when the model writes a sentence as chat text AND repeats it verbatim through the reply_to_user call in the same message, the bubble showed the text twice. rbowen's order of record (2026-12-11, "please repeat your output into the chat ... dont use the tool") is that the repeat must not double. This drop-in repins pi-web.service past c589e36242389cab7577489ab2dbca6916cefed3 to bb7d692f160138b6099e0f0c528f3564d8583883.

## The change

Commit 5738bf40 on fix/chat-scroll-fling-guard-tail (developed in the main checkout), cherry-picked clean onto the live ebe0996b line as bb7d692f on branch fix/reply-plaintext-chat-render (worktree /tmp/piweb-replyplaintext). Client-only: src/client/src/chatMessages.ts plus its test; the server code at bb7d692f is identical to the running c589e362 server.

- normalizeContent in src/client/src/chatMessages.ts now accumulates the message's emitted chat text (emittedText) and returns [] for a reply_to_user part whose trimmed text extends the emitted text (emittedText.trimEnd().endsWith(replyText.trim())), so the identical repeat renders once instead of twice. A reply that adds new text after the chat text still renders (concatenation, per the chat-render spec), and a reply-only message still replaces empty message text outright.
- The first attempt returned the reply text conditionally and fell through to the toolCall return on duplicates — the fall-through was the defect, caught by the pre-commit hook's staged suite after a pipe-masked vitest exit status hid it.

## Verification

- Test "skips a same-message reply that repeats the message's own text" (src/client/src/chatMessages.test.ts) green at 5738bf40; committing leg's pre-commit hook staged suite 572/572 green. Re-verified on this leg: chatMessages.test.ts 53/53 green at bb7d692f.
- Deployed: release staged at /home/rbowen/.local/share/pipeline-releases/gateway/bb7d692f160138b6099e0f0c528f3564d8583883/ (rsync of dist/), drop-in 99zzzzzzzzz-reply-dedupe-bb7d692f.conf, daemon-reload, restart pi-web.service 2026-12-11 05:37:30 UTC (pi-web-sessiond untouched, no installed-package update).
- Live checks on this leg: pi-web.service active with the bb7d692f drop-in loaded; the SPA at http://localhost:8504 references assets/index-BRh0qhSZ.js; that asset answers 200 (994,368 bytes) and contains the emittedText dedupe code.
- Pushed to origin (github.com:ReeceBDev/pi-web): fix/chat-scroll-fling-guard-tail a7e91066..5738bf40, fix/reply-plaintext-chat-render ebe0996b..bb7d692f.

## Notes

- Diagnosed and resolved on the way: 25 vitest suite-load failures in the worktree were /tmp per-user quota exhaustion caused by a 2.0G tool-saved bash log; the log is deleted and tmpfs use is back to 71%. Environment noise, not a code fault.
- Revert: rm the drop-in → systemctl --user daemon-reload → restart pi-web.service (or repin 99zzzzzzzz-reply-plaintext-c589e362.conf).
