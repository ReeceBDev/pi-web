# DEPLOY 2026-12-02 — relay successors land live in the tasks list

rbowen's report (2026-12-01, "Investigate, rectify, push, deploy"): when a
relay handoff fires and creates a new session in pi-web, the new session
does not appear in the tasks list until a manual refresh.

## Root cause (journal-proven)

A "+ New Work" pipeline pending start never resolves or fails: it creates
no backend session (the run launches over `/api/pipeline-runs`, and its
row id is client-fabricated), so neither `resolvePendingSessionStart` nor
`failPendingSessionStart` ever fires; rows restored after a reload
re-register the same way. `hasPendingStartFor(cwd, machineId)` in
`src/client/src/controllers/sessionController.ts` therefore stayed true
for the whole page session, and every `session.created` broadcast for
that workspace — relay-handoff successors included — parked in
`applyCreatedSession` as `created-suppressed`, never upserted into the
live list. The 60s park TTL kept it out of refresh stripping, but the
live upsert was already dropped; only a manual refresh showed it.

Journal evidence (`journalctl --user -u pi-web.service`):
`vanish-diag kind:created-suppressed` for every relay successor in
`/home/rbowen/agentic-observation-tooling` (Nov 30–Dec 01), while
`created-upsert` still fired in `/home/rbowen/pi` (workspace without a
pipeline row).

## What changed

Branch `fix/relay-successor-live-tasks-list`, commit
`ee407e07db193fe2c17f9b128cef429061755802` (one commit on top of the
live `42e640fd` line), pushed to origin. Worktree
`/tmp/piweb-relay-park-fix`.

Client only: `hasPendingStartFor` now also ignores
`pending.pipeline === true` starts — same treatment as discarded starts.
A pipeline row can never collide with a real `session.created`, because
no session.created can belong to one.

## Verification

- Parent-commit build (`42e640fd`) reproduces the served bundle
  `index-CzRWsrWr.js` byte-exact (sha256 `5fcf574c…`), so the new bundle
  `index-CTLjSYwZ.js` differs from live by this commit only.
- Regression test in
  `src/client/src/controllers/sessionController.pendingStarts.test.ts`:
  a created relay successor lands in the list while a pipeline pending
  start is open; targeted file 19/19 green.
- typecheck + eslint clean; full suite 5138 passed (3 failed, none
  mine: the two terminal-plugin test files fail to LOAD on clean base
  too — pre-existing environment issue — and `piWebStatus` stale +
  `serverPluginSessiondRecovery.child` + `requestCancellation` timed out
  once each under full-suite load; all three pass standalone).
  Pre-commit hook ran 483 related tests green (ECONNREFUSED noise from
  tests probing a local dev server that is not running; tests pass).

## Deploy

- Gateway release
  `/home/rbowen/.local/share/pipeline-releases/gateway/ee407e07db193fe2c17f9b128cef429061755802/`
  (rsync of the worktree `dist/` into `dist/`, immutable).
- Drop-in
  `/home/rbowen/.config/systemd/user/pi-web.service.d/99zzzzz-relay-park-fix-ee407e07.conf`
  repins the web/API process onto that release (sorts after the
  `99zzzz-row-color-sync-cfe54d7d.conf` file, which stays as the
  one-step revert target).
- `systemctl --user daemon-reload && systemctl --user restart
  pi-web.service` on 2026-12-02 ~16:17 UTC. `pi-web-sessiond` untouched —
  client-only change, no installed-package update, no sessiond restart
  (a sessiond restart kills active sessions and was NOT authorized for
  this change).
- Verified: service active and repinned onto the `ee407e07…` release,
  `http://localhost:8504/` serves the app shell referencing
  `index-CTLjSYwZ.js`, the served bundle is byte-identical to the
  worktree build (same sha256), `/api/projects` answers 200, gateway
  journal clean (only the pre-existing ES-module/SQLite start warnings).

## Rollback

`rm /home/rbowen/.config/systemd/user/pi-web.service.d/99zzzzz-relay-park-fix-ee407e07.conf`
then `systemctl --user daemon-reload && systemctl --user restart
pi-web.service` — repins onto the `cfe54d7d` release. No state to
migrate: the change is a pure gate exclusion in the client.

## Post-deploy live proof

The next relay handoff fired from the tooling workspace should log
`vanish-diag kind:created-upsert` (not `created-suppressed`) for the
new successor session in the pi-web journal, and the successor should
appear in the tasks list on every open device without a refresh.
