# Deploy 2026-12-25 — created-park-release-scope (chats missing until refresh)

rbowen reported chats not appearing in the tasks list until a page refresh and ordered "go on then fix that shit". This is the deploy record for the fix.

## Diagnosis of record

journald vanish-diag (pi-web journal, not Loki) showed `created-suppressed` firing eight times — seven on Dec 22 between 18:45 and 20:20, one Dec 25 09:20 — for cwd /home/rbowen/pi (plus /home/rbowen/boxing-app Dec 22 18:52), while a real "+ New" pending start held the created-announcement park open in the browser. The 2026-12-02 pipeline-park fix (ee407e07) was verified live in the served bundle, so the gate only closed for genuine creates. The leak: the three settle paths that run after the user navigated elsewhere (`resolvePendingSessionStart` success, `failPendingSessionStart` failure and discard, all in `src/client/src/controllers/sessionController.ts`) called `takeSuppressedCreatedSessionsFor` — deleting the parked chats from the park — without applying them: `applyReleasedCreatedSessions` only wrote the live list and only when the user was back on that workspace+machine. A loaded workspace is never re-fetched on return (its `sessionsByWorkspacePath` cache is the source of truth), so the parked chat stayed invisible for the rest of the page session; the 60s `SUPPRESSED_CREATED_TTL_MS` filter on fetched lists also masks refreshes inside the park window.

## What shipped

commit faa6e2da on new branch fix/created-park-release-scope (built from live 84c49192): `applyReleasedCreatedSessions` now also upserts every released chat into `sessionsByWorkspacePath` for its loaded workspace (machineId guard kept — caches are wiped on machine switch and re-fetched on return, so a cross-machine release stays self-healing); the live-list write is unchanged; all three settle paths call it unconditionally; every release emits a vanish-diag `created-released` line (cwd, machineId, count, cached, listed) so future occurrences name their path in journald. Three regression tests added to `sessionController.pendingStarts.test.ts` (resolve-elsewhere, fail-elsewhere, current-settle mirrors into cache).

## Verification

Full fork gate on the fix tree: typecheck, eslint, knip clean; vitest 476 files / 5167 tests passed with only the two pi-web-plugins/terminal suites failing on the fs-denied symlinked xterm.css (documented pre-existing per commits a9f88f08 and 24822003). Parent proof: 84c49192 rebuilt in /home/rbowen/pi/pi-web-parentproof produced index-CiU2BHmK.js byte-exact vs the served bundle (sha256 41dfa766c23e7c2a5a40aa5507b1bba795cda71a0b64bcf8a5d8417e547d64ee). New client bundle index-lI7O3Bfl.js contains the created-released diag string.

## Deploy mechanics

Release installed at /home/rbowen/.local/share/pipeline-releases/gateway/faa6e2da36377df1d958a577aa750c17e3783dd2/dist (rsync from the worktree build). Drop-in /home/rbowen/.config/systemd/user/pi-web.service.d/99zzzzzzzzzzzzzzzzzz-created-park-release-scope-faa6e2da36377df1d958a577aa750c17e3783dd2.conf pins ExecStart (sorts after the 17-z handoff-banner drop-in). daemon-reload + pi-web.service restarted; pi-web-sessiond untouched. Live check: MainPID 298693 runs the faa6e2da release; http://127.0.0.1:8504/ serves the SPA referencing index-lI7O3Bfl.js.

## Instant rollback

Repin ExecStart to /home/rbowen/.local/share/pipeline-releases/gateway/84c49192f5e77c4d328614abb134680f08b62d33/dist/server/index.js (restore the 99zzzzzzzzzzzzzzzzz-handoff-banner-recorded-84c49192… drop-in as the last-sorted conf), daemon-reload, restart pi-web.service.

## Environment notes from this leg

The bare repo /home/rbowen/pi/pi-web-fork still carries stale non-tracked working files (an old checkout); all git operations must go through worktrees, and `git status`/`git diff` fail in that directory — this is the standing layout, not a defect to fix on this box without rbowen's order. /tmp is a usrquota tmpfs effectively full for rbowen (even 5 MB writes fail with EDQUOT); build worktrees now live on the home disk (/home/rbowen/pi/pi-web-created-park, /home/rbowen/pi/pi-web-parentproof), and worktrees get node_modules automatically (it is a tracked symlink to /home/rbowen/pi/pi-web-fork/node_modules).