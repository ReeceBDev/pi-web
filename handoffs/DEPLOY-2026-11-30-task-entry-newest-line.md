# DEPLOY 2026-11-30 — task entry always lands on the newest message's top line

rbowen's spec: opening a task chat in pi-web positions the scroller so the top
line of the most recent message is visible, always — at the top of the screen
when that message is longer than the viewport, otherwise at the true bottom,
never past the last message into blank space.

## What was wrong

The 2026-11-10 task-entry fix (rbowen, `720bd81e` era) aligned the newest
message's top line once, in a single animation frame, at session switch. That
one shot missed the cases that actually occur:

- First open of a task with no cached transcript: the alignment ran against an
  empty DOM and no-oped; when the messages arrived they fell through the
  pin-to-bottom path, so a long newest message showed its END, not its start.
- Stale cached transcript: alignment landed on the cached newest message; the
  refresh that brought the real newest message did not re-align, leaving its
  top line below the screen.

## The fix

Branch `fix/task-entry-newest-line`, commit `95795781` (client-only, one
commit on top of the live `fix/chat-vanish-guards` line `419cfac6`), pushed to
origin. Files: `src/client/src/components/ChatView.ts` and
`src/client/src/components/ChatView.taskEntryScroll.test.ts`.

- Entry placement is a small state (`entryAlignSessionId`): it re-applies the
  placement whenever the entered session's content arrives or changes
  (messages, pending ask/dialogs), and ends at the first user scroll (wheel,
  touch drag, scrollbar — any unsuppressed scroll event on the chat scroller).
- `alignLastMessageToTop` clamps its scrollTop write to the scrollable range
  explicitly: long newest message → top of screen; short one → true bottom.
  It unpins only when the clamp did not land at the bottom, so the
  jump-to-bottom pill no longer shows for a view already at the end.
- Live tasks and queued prompts still pin to the bottom and follow (unchanged
  decision from the 2026-11-10 tests).

## Verification

- Parent-commit build (`419cfac6`) reproduces the previously served bundle
  `index-DpF_7Y-S.js` exactly, so the new bundle `index-Dh4paOhy.js` differs
  from live by this commit only.
- Client suite 2084 tests green (202 files); typecheck, knip, eslint clean;
  pre-commit hook ran 323 related tests green.
- 4 new test cases: clamp-to-bottom, empty-cache first open, stale-cache
  re-land, user-scroll cancels.

## Deploy

- Gateway release
  `/home/rbowen/.local/share/pipeline-releases/gateway/957957813ee0976233ffdb14d67189e576bc8393/`
  (rsync of the worktree `dist/`, immutable).
- Drop-in
  `/home/rbowen/.config/systemd/user/pi-web.service.d/99zz-task-entry-newest-line-95795781.conf`
  repins the web/API process onto that release.
- `systemctl --user daemon-reload && systemctl --user restart pi-web.service`
  on 2026-11-30 ~03:47 UTC. `pi-web-sessiond` and `pi-web-ui` untouched.
- Verified: service active, `http://localhost:8504/healthz` serves the app
  shell referencing `index-Dh4paOhy.js`, the served bundle contains the new
  code (`entryAlignSessionId`), `/api/projects` answers 200, zero errors in
  the pi-web journal since restart.

## Rollback

`rm /home/rbowen/.config/systemd/user/pi-web.service.d/99zz-task-entry-newest-line-95795781.conf`
then `systemctl --user daemon-reload && systemctl --user restart pi-web.service`
— repins the web/API process onto the chat-vanish-fix release `7ecd83e3c`.
