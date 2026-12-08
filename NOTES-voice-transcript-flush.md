# Why live voice calls were not recorded (2026-12-08)

Session `20261208_100724_709370` (profile `default`, Webapp, ~10:07–10:26): 12 delegations stored,
0 rows in `voice_transcripts`. An earlier call that morning, `20261208_094330_dd49f9` (09:43–10:06,
18 delegations), has no rows either. Before this, `voice_transcripts` had never held a row.

## 1. Was it deployed? Yes, server side, fully

- Fork: PR #2 (`4d807749`, `72718445`) is merged into `hecht` (`6e661b36`).
- Homelab: `4ec9a7e` (overlay rebuilt from `hecht` + `r2_voice_transcript.py`) is on `main`, and
  Komodo's deployed hash for stack `hermes` (`e85d446`) contains it. The app container was
  redeployed at 22:18 and 22:37 on 2026-12-07 and has run since 22:38.
- In the container, `python3 -S /opt/r2-patches/check_patches.py` prints all `OK`, including
  `voice-transcript guard`, `voice-transcript live`, `voice_transcripts table` and
  `voice-transcript-record (Webapp half): found in the bundle the gateway serves` (the overlay copy in the container's temp dir).
- The gateway runs in `/opt/hermes/.venv` (`ps`), where compose mounts `zz-r2-patches.pth`, so the
  patch is loaded by the serving process.
- Client: the call came from the **Webapp**, not the desktop app. Every auth event is
  `provider: basic` via Traefik (`172.16.5.1`), and gui.log shows the session's turns on the
  `tui_gateway.ws` socket. No Hermes desktop app is installed on the workstation.

So no deploy step is missing. The server side would have stored rows.

## 2. Did the client ever call `voice.transcript.record`? No, almost certainly

- `errors.log`, `gui.log` and `agent.log` have no line about the method. The owner doesn't log
  successful RPCs, but it doesn't log refusals by default either, so this alone proves nothing.
- **The session's own birth time is the clearest evidence.** The new bundle (`72718445`) creates a
  new chat's session on the call's first finished utterance (`$ensureChatSession` in
  `recordLiveTranscript`), about 1.75 s after the user first stops talking. The old bundle creates it
  only when the first delegation is submitted. Session `20261208_100724_709370` was created at
  10:07:24.709, 0.7 s before the first delegation was accepted (10:07:25.436). Yet that delegation's
  `api_content` carries four earlier user utterances ("right now? I think we should…", "have about
  me…", "And maybe some of your own…"). The call ran well before the session existed, so the
  recorder's session-creation path never ran: **the tab ran a bundle without the recorder.**
- Why: a Webapp tab keeps the JavaScript it loaded. A gateway restart only drops the WebSocket, and
  the SPA reconnects without reloading, so the tab keeps the old code indefinitely. In
  `dashboard-auth.log`, the last provable full page load (a burst of rejected `/api/sessions`,
  `/api/profiles/active`, `/api/auth/me` with an expired cookie) is at **2026-12-08T02:56:58Z =
  21:56 local on Dec 7**. That is before both restarts that shipped the recorder (22:18, 22:37).
  Every later event is only a `ws-ticket` (a socket reconnect). (A reload with a still-valid cookie
  leaves no trace, so this log alone is suggestive, not proof. The session birth time above is the
  stronger evidence.)
- Nothing in the renderer notices that the served build changed (no service worker, no build check
  in `apps/desktop/src`). The old tab had no way to tell Ryan it was stale.

**Root cause: not a server bug and not a missing deploy step. The Webapp tab predated the deploy
and kept running the pre-recorder bundle, and nothing told the user.**

## 3. Why no call-end flush, and what else was wrong in the recorder

With no recorder in the tab, there was nothing to flush. Reading the recorder for the call-end path
turned up two real defects that would also lose calls with the right bundle:

1. **A transient disconnect permanently dropped the rest of the call.** `LiveTranscriptSync`
   counted *any* thrown send as a failure and stopped for good after 3 in a row ("an older backend
   without the method"). While the gateway socket is down or reconnecting (here: closes at 09:56,
   10:26:42 and 10:31:23), each settled utterance's send rejects within seconds. Three of them
   stopped the recorder, and from then on nothing was sent, not even by the final flush at call end.
   A reconnect mid-call lost everything after it. (Test: *a gateway that stops answering mid-call
   loses nothing*, red on `hecht`.)
2. **Every stop was silent.** Method missing, refusals, `stored: false`, and words waiting forever
   for a session all ended recording with no signal in the UI.

"The session still shows as live / never ended" is expected and unrelated: Webapp/desktop local
chats never get `ended_at` (they stay resumable). A voice call ending doesn't end its chat.

## The fix (branch `cos/voice-transcript-flush`)

- `apps/desktop/src/lib/voice-live-transcript.ts`: failures are classified.
  - `-32601` (method not found): stop at once (`unsupported`).
  - An answered JSON-RPC error (a refusal): stop after 3 in a row (`refused`, with the reason).
  - **No answer** (socket closed, reconnecting, timeout): never counts toward the stop. The words
    stay pending and a retry timer (2 s, 5 s, 15 s, 30 s, then every 60 s) sends them without
    waiting for new speech. After the call ends, retries continue up to 6 more times (about 3 min)
    before reporting the words lost.
  - Deferred (no session yet): retried on the same timer. After 10 s of waiting it reports `waiting`.
  - Each change is reported as `TranscriptHealth` (`saving | waiting | retrying | stopped`).
- `use-voice-live-conversation.ts`: the health goes straight into the call UI as one persistent
  warning toast (*Call transcript not being saved*, with the reason and the count of waiting lines).
  It updates in place and clears itself once a send succeeds. `stored: false` (config off), method
  missing, refusals, waiting for a session and words lost after the call all show it.
- `store/webapp-freshness.ts` (the root cause): in the browser host, the Webapp re-reads the served
  `index.html` when the tab comes back into view and every 15 min. When it names a different entry
  module than the one this page runs, it offers *Reload* (a persistent toast with a button; never an
  automatic reload, which would end a live call or drop a draft).
- Copy in en/de/es/fr/zh. ar/ja/ru/zh-hant are listed in `overlay-gaps.json` like the other live-voice
  keys. Docs: `website/docs/user-guide/features/voice-mode.md`.

Tests (`apps/desktop`, `pnpm exec vitest run …`):
- `src/lib/voice-live-transcript.test.ts`: 6 new cases (reconnect mid-call loses nothing; method
  missing; 3 refusals; off; waiting for a session; bounded retries after the call). All 6 fail on
  `hecht`'s recorder.
- `src/app/chat/composer/hooks/use-voice-live-conversation.transcript.test.ts`: the warning appears
  in the notifications store during the call and clears after a successful retry; method missing
  warns at once.
- `src/store/webapp-freshness.test.ts`: new build offered once (on visibility and on the timer); the
  same module spelled differently is not "new"; an unreadable index is never "new".

No Python changed: the owner side was verified working (the route E2E in
`tests/gateway/test_canonical_tui_desktop_routes.py` plus `check_patches.py` live).

## Deploy (not done here)

Rebuild the overlay from `hecht` once this PR is merged
(`stacks/hermes/patches/build-webapp-overlay.sh hecht`), commit `patches/webapp/`, push homelab
`main`, and let Komodo redeploy. Then **reload every open Webapp tab once**. This deploy is the last
one where that has to be done by hand: tabs opened after it will offer the reload themselves.
Do it now even before this PR: today's open tab still lacks the recorder that is already deployed.

## (a) Live check after deploy

1. Reload the Webapp tab (hard reload). In DevTools → Network, confirm `index.html` loads an
   `assets/index-*.js` equal to the one in the rebuilt `patches/webapp/index.html`.
2. Open a **new chat**, start a GPT-Live call, say one sentence the voice answers itself ("what time
   is it?"), wait 5 s, then ask something it delegates ("check my calendar for tomorrow"), wait for
   the answer, end the call.
3. Expected within **5 s of the first sentence**, before any delegation: the session exists and has
   rows. In the container:

   ```sh
   /opt/hermes/.venv/bin/python - <<'PY'
   import sqlite3
   c = sqlite3.connect('file:/opt/data/state.db?mode=ro', uri=True)
   for r in c.execute("select session_id, call_id, seq, speaker, delegation_id, substr(text,1,50), "
                      "datetime(recorded_at,'unixepoch','localtime') from voice_transcripts "
                      "where recorded_at > strftime('%s','now') - 600 order by id"):
       print(r)
   PY
   ```

   Rows appear for both speakers. The user line of the delegated request carries a `delegation_id`,
   and so does the assistant line that spoke the answer. The session's `started_at` is **earlier**
   than its first `messages` row (the recorder made it, not the delegation).
4. Failure UX: during a call, stop the gateway briefly (or take the laptop offline for ~10 s). A
   warning *Call transcript not being saved — … Retrying; N line(s) waiting* appears within ~2 s of
   the next utterance and clears once the socket is back. The rows for those lines then appear.
5. Stale-tab UX: with a tab open, redeploy any overlay change and focus the tab. *Hermes was updated
   — Reload* appears.

## (b) Nightly smoke invariant

Every session with a live-voice delegation in the last 24 h has at least one `voice_transcripts` row
(on itself or a compression child). Zero rows returned = healthy:

```sql
SELECT s.id FROM sessions s JOIN messages m ON m.session_id = s.id WHERE m.role = 'user' AND m.timestamp > strftime('%s','now') - 86400 AND m.api_content LIKE '[Note: this message is a delegation from a live spoken conversation%' AND NOT EXISTS (SELECT 1 FROM voice_transcripts v WHERE v.session_id = s.id OR v.session_id IN (SELECT c.id FROM sessions c WHERE c.parent_session_id = s.id)) GROUP BY s.id;
```

Run against the live DB today, it returns `20261208_094330_dd49f9` and `20261208_100724_709370`.
(It can't see calls that never delegated. Those are covered by the live check and the in-call
warning.)
