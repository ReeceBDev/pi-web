# DEPLOY 2026-11-30 — task entry settle window (long chats land on the newest line)

Follow-up to `DEPLOY-2026-11-30-task-entry-newest-line.md`. rbowen reported the
deployed `95795781` build still failed for chats taller than the screen: opening
a task landed at a random height instead of the newest message's top line.

## What was wrong

The chat scroller sets `overflow-anchor: none`, so layout that settles after
the entry placement write — images decoding, code fonts loading, markdown
measuring — drifts the newest line away from where it was put, and nothing
corrects it. The placement was a single write per content change; on long
chats the drift beat it every time.

## The fix

Branch `fix/task-entry-newest-line`, commit `2916844f` (client-only, one
commit on top of the live `95795781` line), pushed to origin. Files:
`src/client/src/components/ChatView.ts` and
`src/client/src/components/ChatView.taskEntryScroll.test.ts`.

- The entry placement now runs a bounded settle window (`runEntryAlignSettle`):
  for 30 frames (same window as the prepend restore) each frame re-asserts the
  placement, but only when the scroller's geometry (scrollTop / scrollHeight /
  clientHeight) actually changed since the previous frame — with stable
  geometry the placement is held and nothing is written.
- The window ends early at the first scrollTop move it did not write itself
  (scrollbar, keys): that is user intent, and the entry flag clears.
- In an unusable viewport the window parks instead of rescheduling, so fake
  frame environments cannot chain it forever.
- The window's scroll-save suppression outlives the placement write, so its
  two release frames are token-checked before they schedule and canceled on
  removal and session switch — a frame scheduled past disconnection would
  otherwise resurface inside whatever `requestAnimationFrame` the environment
  installs later (happy-dom queues frames across tests, which is what broke
  PiWebApp.keyboard's delayed-focus test; fixed without weakening the window).

## Verification

- Parent-commit build (`79fff9ad`) reproduces the served bundle
  `index-Dh4paOhy.js` exactly, so the new bundle `index-L219iku5.js` differs
  from live by this commit only.
- Client suite 2085 tests green (202 files); typecheck + eslint clean; the
  pre-commit hook ran 324 related tests green.
- New test case: drift correction — a newest line that moves up mid-window
  (anchor docTop 5600 → 5100) is followed back onto the screen within the
  settle window.

## Deploy

- Gateway release
  `/home/rbowen/.local/share/pipeline-releases/gateway/2916844fb726fb8e38c2e26cebedaef0de255a82/`
  (rsync of the worktree `dist/`, immutable).
- Drop-in
  `/home/rbowen/.config/systemd/user/pi-web.service.d/99zzz-task-entry-newest-line-2916844f.conf`
  repins the web/API process onto that release (sorts after the `99zz` leg-1
  file, which stays in place as the revert target one step back).
- `systemctl --user daemon-reload && systemctl --user restart pi-web.service`
  on 2026-11-30 ~04:33 UTC. `pi-web-sessiond` and `pi-web-ui` untouched.
- Verified: service active, `http://localhost:8504/` serves the app shell
  referencing `index-L219iku5.js`, the served bundle contains the new code
  (`entryAlignSessionId`), `/api/projects` answers 200, zero errors in the
  pi-web journal before the restart.

## Rollback

`rm /home/rbowen/.config/systemd/user/pi-web.service.d/99zzz-task-entry-newest-line-2916844f.conf`
then `systemctl --user daemon-reload && systemctl --user restart pi-web.service`
— repins onto the leg-1 release `95795781` (whose own drop-in remains and takes
over again).
