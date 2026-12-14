# DEPLOY 2026-11-30 — row colours sync across devices (server-owned marks)

Follow-up to the 2026-11-10 row-marker feature (`cc946b1d`, per-row colour
marks in the session/task list). That build kept marks in per-device
localStorage: a mark set on the phone never appeared on the desktop, and
clearing browser data erased it. rbowen asked for the marks to live on the
daemon and propagate live, plus a marker button that shows the selected
colour. Authorization: "Go. Deploy. Test." (2026-11-30).

## What changed

Branch `feat/row-color-sync`, commit `cfe54d7d0028f1a96fb4f1a7528a1e041fa407eb`
(one commit on top of the live `5a15ae33` line), pushed to origin. Worktree
`/tmp/piweb-row-colors`.

- Server: durable store `sessionRowColorStore` (`<dataDir>/session-row-colors.json`,
  mode 0600, atomic rename, exclusive queue, strict #rrggbb validation, 4096
  marks max, malformed load drops to empty). Routes in `sessionRoutes`:
  `GET /api/sessions/row-colors` and
  `PUT /api/sessions/:sessionId/row-color`, each publish-global
  `sessions.rowColor` events so every open device updates live. Store is
  constructed in `sessiond` and answers 503 when absent.
- Client: `SessionRowColorsController` keeps a per-machine mirror in
  localStorage (`pi-web.sessionRowColors[.<machineId>]`) for instant render,
  refreshes on boot/reconnect/machine switch/resume with a stale-revision
  guard, sets optimistically and reverts on failure, and migrates legacy
  per-device marks to the daemon on the first snapshot.
- Look: the marker button now fills with the selected colour; dark colours get
  a white glow border, light colours (luminance >= 150) a #1e40af border.

## Verification

- Parent-commit build (`5a15ae33`) reproduces the served bundle
  `index-L219iku5.js` exactly, so the new bundle `index-CzRWsrWr.js` differs
  from live by this commit only.
- Full suite: 5139 passed (476 files). Three reds, none mine: the two
  terminal-plugin test files fail to LOAD on clean base `5a15ae33` too (vite
  resolves @xterm from `/home/rbowen/pi/pi-web-fork/node_modules` — pre-existing
  environment issue), and `requestCancellation` timed out once under full-suite
  load but passes standalone. typecheck + eslint clean; pre-commit hook ran
  2305 related tests green.

## Deploy

- Gateway release
  `/home/rbowen/.local/share/pipeline-releases/gateway/cfe54d7d0028f1a96fb4f1a7528a1e041fa407eb/`
  (rsync of the worktree `dist/` into `dist/`, immutable).
- Drop-in
  `/home/rbowen/.config/systemd/user/pi-web.service.d/99zzzz-row-color-sync-cfe54d7d.conf`
  repins the web/API process onto that release (sorts after the
  `99zzz-task-entry-newest-line-2916844f` file, which stays as the one-step
  revert target).
- `systemctl --user daemon-reload && systemctl --user restart pi-web.service`
  on 2026-11-30 ~14:59 UTC. `pi-web-sessiond` untouched at this point.
- Verified: service active, `http://localhost:8504/` serves the app shell
  referencing `index-CzRWsrWr.js`, the served bundle contains the new code
  (`sessions.rowColor`), `/api/projects` answers 200,
  `/api/sessions/row-colors` answers 404 — expected until the sessiond
  restart lands the new routes.
- Installed package updated: prior dist backed up to
  `/tmp/piweb-dist-backup-1796050789.tgz`, then `npm pack` of the worktree and
  `npm install -g --prefix ~/.local` of the resulting tgz. The running
  `pi-web-sessiond` keeps the old code until it restarts.

## Sessiond restart (authorized, scheduled)

The new routes live in `pi-web-sessiond`, so feature A only goes live after
`systemctl --user restart pi-web-sessiond.service`. THAT RESTART KILLS EVERY
ACTIVE PI SESSION. rbowen authorized it ("Go. Deploy. Test."), and it fires as
a detached timer (~150 s after the deploy finished) so it survives this
session: `systemd-run --user --on-active=150s --unit=piweb-row-color-sessiond-restart
systemctl --user restart pi-web-sessiond.service`. Post-restart checks for the
record: `GET /api/sessions/row-colors` answers 200 `{"colors":{}}`-shaped
JSON, marking a tab on one device updates another open device live, pi-web +
pi-web-sessiond journals clean.

## Rollback

`rm /home/rbowen/.config/systemd/user/pi-web.service.d/99zzzz-row-color-sync-cfe54d7d.conf`
then `systemctl --user daemon-reload && systemctl --user restart pi-web.service`
— repins onto the `2916844f` release. If the sessiond restart already
happened: `tar xzf /tmp/piweb-dist-backup-1796050789.tgz -C ~/.local/lib/node_modules/@jmfederico/pi-web`
(restores the old dist), then restart `pi-web-sessiond.service` too. Marks
written after cutover live only in the new store file and disappear from the
UI on rollback (the store file itself is kept, nothing deletes it).
