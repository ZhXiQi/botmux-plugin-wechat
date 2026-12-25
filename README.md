# botmux-plugin-wechat

Multi-account personal WeChat (iLink) plugin for Botmux with multimodal media download & AES-128-ECB decryption.

## Features

- **Multi-account**: Run multiple WeChat accounts concurrently, each with isolated `private/accounts/<key>/` credentials, poll cursor, dedupe ledger, `botId` binding, and `allowFrom` allowlist.
- **Multimodal inbound**: Downloads and decrypts WeChat CDN images, voice, files, and videos (`media.js`), passing `<attachments>` paths to Botmux async trigger API (`/api/trigger`). A voice transcript does not replace the original audio when WeChat provides both. The decrypted SILK V3 header takes precedence over a conflicting encoding hint.
- **Segmented replies**: Splits replies into <= 3,000-byte chunks via `ilink/bot/sendmessage`.
- **Recovery**: Saves inbound messages with the account cursor before dispatch. Replays an interrupted Botmux admission with the same request and resumes unsent reply chunks with their original client IDs.
- **Dashboard & CLI**: Built-in QR login, pairing verify code, account enable/disable, and logout.

## Install

```bash
botmux plugin install https://github.com/ZhXiQi/botmux-plugin-wechat.git
# or locally:
botmux plugin install . --link
botmux plugin enable wechat
botmux plugin service start wechat
```

## CLI Commands

```bash
botmux wechat:status
botmux wechat:login --bot <cli_xxx>
botmux wechat:login --account <accountId|key>
botmux wechat:verify <code> [--challenge <challengeId>]
botmux wechat:configure --account <accountId|key> [--bot <cli_xxx>] [--allow-from id1,id2] [--enable|--disable]
botmux wechat:queue list --account <accountId|key>
botmux wechat:queue hold --account <accountId|key> --job <id>
botmux wechat:queue retry --account <accountId|key> --job <id>
botmux wechat:queue discard --account <accountId|key> --job <id> --confirm
botmux wechat:cutover --account <accountId|key> --reviewed [--handled senderId:messageId,...]
botmux wechat:rollback <prepare|cancel>
botmux wechat:logout --account <accountId|key> [--discard-pending]
```

## Delivery and recovery

- Pause stops both receiving and delivery; already saved jobs resume when the account is enabled again. After iLink `-14`, use the account's **重新扫码** button or `wechat:login --account <accountId|key>`. Renewal keeps the existing Bot, allowlist, and other omitted settings. A manually paused account stays paused. Each numeric pairing-code submission is bound to one QR challenge. When using multiple CLI sessions, pass the `challengeId` shown by `wechat:login` or `wechat:status` explicitly. Without `--challenge`, the CLI selects the currently displayed challenge before submitting the code. Pass an explicit `--allow-from ""` to clear the allowlist.
- Configuration writes check the revision that was read before editing. Dashboard sends only changed fields. If an update conflicts with changes made elsewhere, review the current configuration, discard the old draft, and edit again.
- Jobs for one contact are processed in order, independently of other contacts and of the account's receive loop. A full inbox temporarily stops fetching rather than dropping messages. Empty polls with no cursor change do not rewrite the journal; the last response time is still shown while the service is running.
- Admission errors that need an operator, such as a rejected Bot binding or permission denial, hold the job immediately. Other admission errors retry with persisted backoff and hold after eight failures. Holding preserves the original request and lets later jobs for that contact proceed, subject to the held-queue limit. A rejection of a replay does not prove an earlier attempt never ran, so the plugin keeps that request for reconciliation.
- During result lookup, the plugin retains the `sessionId`/`triggerId` and retries transient failures with persisted backoff. A Core `503` does not count as a missing receipt. Eight consecutive definitive receipt misses or ten minutes without a result hold the job and let the next job proceed. An operator retry renews the wait period and uses the original receipt; it does not cancel or restart the Core turn.
- A reply chunk is acknowledged by an explicit numeric iLink success or, when both status codes are absent, a valid nonzero uint64 server `message_id` with no other fields beyond an optional empty `errmsg`. HTTP success alone is not an acknowledgment. Definite send rejections can end delivery; an unconfirmed delivery at its retry limit is held rather than marked delivered. Confirmed chunks stay confirmed, and retries reuse the remaining chunks' `client_id` values. This does not guarantee exactly-once delivery on WeChat.
- Dashboard and `wechat:status` show pending, held, and recent terminal failures, plus a count of recent malformed inbound entries skipped without blocking valid messages or discarding the batch cursor. An unreadable account stops independently and surfaces a storage error. Back up and repair the affected files with the service stopped; do not reset its inbox or cursor to clear the error.
- If the bound Bot changes, unfinished jobs prepared for the previous Bot are marked failed rather than replayed into the old Bot or dispatched again to the new one.
- On upgrade, any session already mapped to multiple contacts is detached from all of them, and replies still queued for that shared session are marked failed. New messages start a separate session for each contact.

### When iLink issues a new binding after `-14`

Use **重新扫码** on the expired account (or `wechat:login --account <accountId|key>` without overrides). If iLink returns the same binding ID, the plugin renews it in place and preserves the inbox and configuration. If iLink returns a new, unused binding ID for the **same explicitly identified WeChat user**, confirming on the phone is enough: the plugin replaces the expired binding automatically. No additional Dashboard confirmation is needed.

The replacement uses the same Bot and starts with an empty inbox and an owner-only allowlist. Only after the new credentials and inbox are durably saved does the plugin remove the old local binding, state, and cached attachments. It creates no archive, migrates no old state, and does not revoke authorization in WeChat or delete Core sessions. A missing or different scanner ID, existing target state, another enabled binding for the same user, or a changed source configuration prevents replacement. New-account enrollment is not a replacement.

An old binding with pending or held jobs is not automatically removed. Inspect the jobs with `wechat:queue list` and reconcile them before retrying; the same-ID renewal path can still resume the original inbox.

The plugin prepares the new binding in a private staging directory. If staging fails before the replacement intent is installed, the old binding stays intact and a new scan can retry after storage is fixed. Once the intent is saved, the service resumes any interrupted replacement at startup and retries storage failures. It verifies the exact old and new configurations and checks the old queue again before removing anything. The new binding starts polling after the old paths are safely detached; the old files are then deleted in the background. The Dashboard only reports **旧绑定已移除** once that cleanup succeeds. Temporary replacement files are not an archive and are not listed as accounts.

If `wechat:status` shows a replacement in progress (or `pending_restart` when the service is stopped), do not scan again or downgrade. Inspect the reported error if progress stops. A recovery conflict retains the affected data for inspection; back it up with the service stopped before repairing the local state. Unrelated accounts can continue to run during recovery and cleanup.

Records already marked as replaced by an earlier development build remain disabled and hidden in the Dashboard; upgrading does not silently delete them. `wechat:status` still identifies these rows by `replacedBy`. Their queues can be inspected and reconciled, but the rows cannot be re-enabled, renewed, or used to retry sends. To delete a legacy row and its local attachments explicitly, use `wechat:logout --account <old-key>` after reviewing the queue.

### Held jobs and logout

Use `wechat:queue list` to find the job ID and any Core receipt before reconciling a held task. You can `hold` a pending job that is not currently being processed, `retry` a held job using its saved request, receipt, or unsent chunks, or `discard --confirm` to close it locally. Retry does not recreate a turn for a missing receipt or move an old admission to a different session. Recovering an older admission does not overwrite a newer contact route. Check Botmux and, for uncertain sends, the WeChat conversation first, since a request may have succeeded without an acknowledgment. A held job releases its contact's lane, so its reply may arrive after newer replies if later retried. Held jobs are retained across restarts, count toward inbox capacity, and block rollback. At the 100-job hold limit, further jobs stay pending; none are evicted automatically.

Logout removes local account data and cached decrypted attachments under `private/media/<accountKey>/`. Attachments otherwise remain on disk, including after delivery, so Botmux sessions can still read them. Logout is refused while any work is pending or held unless you explicitly confirm that it can be permanently discarded (Dashboard confirmation or CLI `--discard-pending`). This does not cancel already-submitted Botmux work or remove copies or history stored outside the plugin.

## Upgrading from or rolling back to v0.1.2

**Upgrade:** Let known replies finish, then stop the old service cleanly. Review any old requests whose outcome is unclear in the Botmux trigger history and corresponding sessions (search the old `wechat-<accountKey>-<messageId>` request ID). The old plugin did not journal outgoing trigger requests, so an absent local job—or even a missing audit entry—does not prove that the turn never ran.

After installing v0.1.3 or later, accounts carried over from v0.1.2 can finish locally tracked work, but **receiving stays off** until each account's cutover is confirmed. For old work that must not be re-executed, pass the exact `senderId:messageId` pairs in `--handled`. This skips those messages if iLink redelivers them without skipping other contacts or changing the current cursor. If you cannot determine the sender or the outcome safely, leave the account gated until it is reconciled; do not blindly pass `--reviewed` or reset the cursor. Newly enrolled accounts and accounts already cut over do not need this step again.

Starting with v0.1.4, if cutover reports a storage error, resolve it and repeat the same reviewed command. A retry can resume receiving for a cutover whose marker was already written; it does not reset the cursor or restart a running poller. You cannot add new `--handled` IDs after cutover is recorded.

**Rollback:** While the newer plugin is still running, wait for pending work to finish and reconcile any held jobs, then run `botmux wechat:rollback prepare`. It refuses to proceed if there are any pending or held jobs, or if an account's data is unreadable. If it succeeds, receiving and delivery are frozen across a restart, with the current cursors intact. If the freeze cannot be written durably, the service stops receiving and reports `rollbackDurable: false`. Resolve the storage error and retry `prepare`; do not downgrade until it succeeds. v0.1.2 cannot process the new `received` or `admitting` jobs.

To cancel before stopping the service, run `botmux wechat:rollback cancel`. If the service was already stopped (including when upgrading again after a rollback), run `cancel` on the newer plugin and then follow the upgrade checks and `cutover` again, since the old binary could have run in the meantime.

## Tests

Run `npm test` with Node.js 22+. The integration tests use temporary state and mock iLink, Botmux, and media endpoints on loopback; no real WeChat account or Botmux service is needed.

## Security & Trust Boundary

- **WeChat Account Risk**: Uses the iLink protocol (`ilinkai.weixin.qq.com`). Automated or high-frequency messaging may still trigger WeChat risk controls; using a dedicated secondary WeChat account is recommended.
- **`allowFrom` Trust Boundary**: By default (`allowFrom: []`), only the scanned `ownerUserId` can trigger the bound Botmux Agent. Any `@im.wechat` ID added to `allowFrom` can invoke the Agent with its configured workspace permissions—only add trusted users.
- **Attachment downloads**: Only allowlisted HTTPS CDN destinations are accepted, including after redirects (up to three). Each attachment download is capped at 50 MiB while streaming. Encrypted attachments without a valid decryption key are reported unreadable rather than passed on as plaintext.
- **Local control**: Run one service per plugin data directory. The Core API and authenticated plugin control API are expected on loopback. Control request bodies are capped at 1 MiB; upstream JSON response limits range from 64 KiB for iLink control replies to 8 MiB for batches and Core results.
- **Comparison with `weixin-bridge`**: Unlike `weixin-bridge` (single-account, text-only), `botmux-plugin-wechat` supports multiple concurrent WeChat accounts and multimodal inbound media (CDN download + AES-128-ECB decryption for images, voice, files, and videos).
