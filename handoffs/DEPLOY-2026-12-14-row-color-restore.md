# Deploy record — row-color restore, 2026-12-14

Restored the glowing colour-following task markers, daemon-synced marks, the pipeline SSE event stream, the task-entry landing fixes and the relay-successor live-tasks fix to the live Hephaestus gateway, by merging the diverged integrated line back into the deployed branch. Root cause of the loss: the 2026-12-13 reply-fivekeys/bold-headers legs were built in the `/tmp/piweb-fivekeys` worktree, which sat on the stale base `fix/chat-scroll-fling-guard-tail` and never contained `cfe54d7d` (row-color-sync) or the pipeline/tasks work that the deployed `fix/reply-plaintext-chat-render` line (tip `b8840e79`, served 2026-11-30 through 2026-12-11) carried; nothing was ever deleted.

## What shipped

- Fork `/home/rbowen/pi/pi-web-fork`, branch `fix/chat-scroll-fling-guard-tail`, merge commit `2fb099e27f4bc05055b8b1cc2416e33587d88372` = merge of `fix/reply-plaintext-chat-render` tip `b8840e79` into `a71db9ad` (the previously deployed HEAD), authored by the rbowen-authorized "go on" leg.
- Conflicts: exactly two files, `src/client/src/chatMessages.ts` and `src/client/src/chatMessages.test.ts` — the reply-render work existed on both lines (originals on the glowing line, cherry-pick duplicates plus the newer five-key schema render and bold headers on the deployed line). Resolution is the union: old side kept (`replyTextFromArgs` five-key composer), glowing side's re-word dedupe grafted in (`replyRepeatsChatText`/`isNearDuplicate`/`words` replace the bare `endsWith` checks at both call sites) and its three tests added (7 reply-render tests total).
- Pre-commit hook ran the full suite on the merge: 2397 passed (2397), duration 133s.
- New client bundle `index-CtgGxvu5.js` (previous served: `index-DK43C68-.js`).

## Deploy artifacts

- Gateway release: `/home/rbowen/.local/share/pipeline-releases/gateway/2fb099e27f4bc05055b8b1cc2416e33587d88372/` (`dist/` only, matching the a71db9ad release layout; build log `/tmp/piweb-rowcolor-restore-build.log`, build exit 0).
- Systemd drop-in: `~/.config/systemd/user/pi-web.service.d/99zzzzzzzzzzzzz-row-color-restore-2fb099e2.conf` (sorts after `99zzzzzzzzzzzz-reply-bold-headers-a71db9ad.conf`; only ExecStart differs, pointing at the new release).
- Restart: detached `systemd-run --user --unit=piweb-rowcolor-restore-restart-20261214 systemctl --user restart pi-web.service`; `pi-web-sessiond.service` NOT touched (no sessiond code changed; sessiond runs `~/.local/bin/pi-web-sessiond`, independent of the gateway release), `pi-web-ui.service` (8505) NOT restarted (serves its own install, unchanged).
- Installed `@jmfederico/pi-web` package dist NOT swapped — nothing live serves from it (the gateway serves its own release dist; the installed copy is stale since the 12-13 deploys already skipped the swap).

## Verification (all pass, 2026-12-14 ~16:21 UTC)

- [x] `systemctl --user is-active pi-web.service` = active; MainPID 4066235 runs `gateway/2fb099e2…/dist/server/index.js`.
- [x] Served `/` references `assets/index-CtgGxvu5.js`; fetching that bundle over HTTP shows `row-marker-glow` ×2, `.row-color-marker.marked` ×1, palette colour `Blood red` ×1.
- [x] Server dist contains `sessions/sessionRowColorStore.js` and `sessionRoutes.js` references it (daemon-side mark store back).
- [x] `journalctl --user -u pi-web` since restart: zero error-level lines.
- [x] Note: `/healthz` on 8504 answers the client HTML page, not a JSON sha payload — the live-sha contract here is MainPID + served bundle name.
- [ ] Not done: an end-to-end UI click check of the glow on a real touch device; the served CSS and the 2397-test suite are the evidence (the restored marker code is byte-identical in origin to the build that ran 2026-11-30 → 2026-12-13).

## Rollback (instant)

- `rm ~/.config/systemd/user/pi-web.service.d/99zzzzzzzzzzzzz-row-color-restore-2fb099e2.conf` → `systemctl --user daemon-reload` → `systemctl --user restart pi-web.service` (falls back to `99zzzzzzzzzzzz-reply-bold-headers-a71db9ad.conf`, gateway `a71db9ad…`).
