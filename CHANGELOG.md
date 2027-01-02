# Changelog

All notable changes to selfstore are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
adheres to [Semantic Versioning](https://semver.org/). What each number means
and when one is published: [RELEASING.md](RELEASING.md).

The `0.x` line was the exploration, published while the API was still moving,
and it is no longer on npm. **1.0.0 (23 July 2026) is the first release meant to
be depended on.** The minors since are additive - each names what it added, and
none moved anything that already worked. Backups written by any version stay
readable by every later one; that rule holds across majors and is what the
version number is not asking you to trust.

## [Unreleased]

### Fixed

- **A switch to a blank backup saves the pending edit first.** `attachTarget()` with `wipe: true` (a new named, shared or personal backup in the manager) emptied local data without pushing the last edit to the backup being left. It now flushes first, like a `replace-local` switch, and refuses with `TARGET_WRITE_FAILED` when the edit cannot get there.
- **A Drive reconnect resumes the most recently written namesake.** Two creates racing could leave two owned files with the same name, and the search took whichever Drive listed first; it now asks for `modifiedTime desc`.
- **A WebDAV target keeps the URL it validated.** `webdav.connect()` and `webdav.peer()` built the `Authorization` header once and read the URL from the caller's object on every request: a host changing that object afterwards sent the stored credentials to the new URL, unchecked, and `connect()` could persist a config it had not validated. Both now copy what they were given before checking it.

## [1.8.45] - 2026-12-23

### Fixed

- **A browser with no file picker no longer drops the backup password.** There, `connectFile({ password })` answered `'manual'` and forgot the password without a word: `exportBackup()` and `downloadBackup()` then wrote a **readable** file, `protect()` threw `NOT_CONNECTED`, and with `requireEncryption` every export failed. `connectFlow` lost the host's `password` the same way. The password now encrypts every downloaded copy, `protect()` and `unprotect()` work in that mode, and after a reload the status asks for `unlock()` before the next export; a wrong password is refused.
  - **Affected: Firefox, Safari and every other browser without File System Access, in every version up to 1.8.44.** A file downloaded there after a connect with a password may be readable: open it without one to check, export again, and delete the old copy.
  - Connecting again without a password keeps the one already set; `unprotect()` removes it.
- **The download mode no longer says "saved" when no file holds the data.** Connecting with data already there, or reloading with edits not exported, showed the saved status. It now shows `pending-download` until a copy is written.
- **Connecting no longer hangs on Firefox's storage question.** Every connect waited for the answer to "store data in persistent storage"; left open, it never resolved. The question is still asked.
- **The printed examples run as printed.** Wrong or missing imports in the README, `PEERS.md` and the skill, a label key that does not exist (`status.synced` is `status.saved`), an attribute `<selfstore-gate>` ignores (`recommended` is a property there), and a Drive target attached without checking for a cancelled consent.
- **The docs say that `protect()` needs a connected destination**, and that without a password a destination receives a plain ZIP. The README claimed the cloud only ever sees encrypted bytes.
- **`llms.txt` names `selfstore/passkey`** and no longer says the header of an encrypted backup is unauthenticated: changing it makes the file fail to open. `SPEC.md` said the same of slot ids, and section 7 gave empty associated data where the password envelope uses the `meta.json` bytes; the format is unchanged.
- **The playground** no longer throws on "Download an encrypted backup" when no file is connected, no longer says "Connected" after a closed picker, runs the button of its status line, and installs 1.8.44.

## [1.8.44] - 2026-12-23

### Added

- **`store.record(change)` on the advanced store.** `schedule()`, plus the change itself written to the device at once; the promise resolves when it is there. For an app that owns its data and wants the same guarantee as `put()`. `LocalCache` gains an optional `journal`, which a custom cache may leave out: its edits then wait for the debounced save, as before.

### Fixed

- **An awaited write is no longer lost when the page closes right after it.** `put()`, `putAll()`, `remove()`, `clear()`, `putFile()`, `removeFile()` and `importBackup()` resolved at once and saved 800 ms later; a reload, a closed tab or a killed browser in between lost the edit, and the save on tab hide does not have time to finish. In Chromium, 587 of 600 awaited writes were lost that way, none now. Each edit is written to a journal in the cache before its promise resolves, sealed like the rest, replayed over the snapshot at the next start and dropped once a save holds it.
  - **Affected: every version from 1.0.0 to 1.8.43. Update to 1.8.44.** An app that cannot update yet can `await store.flush()` after a write that must not be lost. An app on the advanced store is not covered by updating alone: call `record(change)` where it calls `schedule()`. An edit already lost this way was never written, so nothing can bring it back; data that had been saved is not affected.
  - The WebKit engine behaves the same: 50 of 50 lost before, none of 50 now (WebKitGTK 2.52, not Safari itself).
  - An awaited write takes about 0.4 ms instead of 0.02, whatever the size of the store: load many records with one `putAll()`, not a loop of awaited `put()`. A large `putAll()` or file is written twice, once in the journal and once in the save.
  - The promise rejects when the device refuses the write (a full quota). The edit stays in memory and the next save tries again. Not awaited, that rejection stays silent.
  - A write that is not awaited can still be lost if the page closes in the same instant.
  - An earlier version opens the same database and ignores the journal; what it edits is not overwritten when the newer one comes back.

## [1.8.43] - 2026-12-23

### Added

- **`attachMirror(target, { password, exclude })` and `createHouseholdGroup({ exclude })`: a published copy can leave data out.** `exclude: { collections: ['secrets'], fields: { accounts: ['token'] } }` drops those collections and record fields from the copy, together with the clocks and hashes that describe them. When a member edits a record they received without a field, this side keeps its own value of it. Attached files always travel, and a copy published before is not recalled. Without `exclude`, nothing changes.
- **`importBackup(file, { apps })` names the apps whose backups are accepted.** With it, only a backup written by this app or by a listed name is imported (`[]` for this app alone); any other throws `FOREIGN_BACKUP` before a password is asked.

### Fixed

- **`importBackup` refuses another app's backup that would only empty the data.** When the header names another app, there are records here, and the file holds none of their collections, it throws `FOREIGN_BACKUP` and replaces nothing. A backup under another name that shares a collection still imports as before, and a header that names no app accuses no one. An app that relied on such an import passes `apps`.
- **A destination that could not be read is read before it is written.** After a failed read, a missing change marker or an unlock, the store holds its write back, reports the edit as unsent and retries; a destination found gone or out of reach raises its gate. A first read that shows another app's backup raises `FOREIGN_BACKUP`.
- **Reopening a backup that reads as empty is an error to retry.** `connectFlow` answered `'started'` and wrote this device's data into it, for `resume()` and for `choose('file', 'open')`. It now stops on `TARGET_UNAVAILABLE`. Choosing a destination to create a backup in still accepts an empty file.
- **Stricter reading of containers, archive entries and clocks.** Every file a released version wrote still opens.

## [1.8.42] - 2026-12-23

### Fixed

- **Connecting with a wrong password no longer answers `'merged'`.** `connectDrive`, `connectFile`, `connectWebdav`, `connectS3` and `connectTarget` attached the encrypted backup, locked the store and still resolved to `'merged'`, documented as "both sides folded, nothing lost". The password is now tried before anything changes, and a wrong one throws `DECRYPT_FAILED`. A password given for a backup that is not encrypted attached and gated the store the same way; it now throws `UNEXPECTEDLY_UNENCRYPTED` first. On the advanced store, `inspectTarget(target, { password })` runs the same check.
- **The deposits file copy a journal notary keeps counts only the deposits it can read.** An empty line closed by two newlines counted as a deposit, so a short copy passed for a complete one and a receipt stayed pending; a copy with a garbled line could not be replaced by a readable one of the same length; and a failed read started the one-minute wait anyway, so a journal that stopped answering hid behind the short copy it served last. Empty lines no longer count, a garbled copy is read again and gives way to a readable one, and the wait starts only after a read that succeeded.
- **A journal notary checks the shape of what it reads.** A deposits line that was JSON but not a deposit (`{}`) counted, shifting every rank after it; a longer garbled copy of the deposits file evicted the sound one for good; and a tour list served as an HTML page with a 200 threw a bare parse error that stopped `completePending()` for every notary. A line must now carry its receipt and digest, only a readable copy replaces a readable one, and an unreadable tour list is `NOTARY_UNAVAILABLE`.

## [1.8.41] - 2026-12-18

### Fixed

- **An edit undone while the destination is unreachable no longer comes back at the next start.** The save skipped any content that hashed like the last push; an offline edit sat in the local cache alone, so undoing it before the push landed matched the remote again and the cache was never rewritten. The cache now carries a flag while it holds content the remote does not, and such a save rewrites it.
- **A backup whose manifest names no known generation is refused.** A `selfstore.json` of `{}`, or one with a `version` this release does not know, read as a valid backup, possibly empty, and `importBackup` could replace sound data with it. It now throws `BAD_FORMAT` before anything is applied. Every released version writes `version: 1`, so no backup any of them wrote stops reading.
- **A completion that answers late no longer overwrites the proof of a newer version of the same file.** `completeProof` and `completePending` wrote the finished proof under its file id without checking that the shelf still held it; a `prove()` on new bytes in between lost its receipt. On a shelf that can be read, the late completion is now dropped and the newer proof kept.
- **An answer that breaks off after its headers is `NOTARY_UNAVAILABLE`.** Only a failed `fetch` was mapped; a body cut off mid-way made a journal deposit a definitive refusal and threw a bare error out of `completePending()`. Reading the body is now covered too, so the proof stays pending and the other notaries are still asked.
- **A renamed attachment keeps its new name in the browser cache.** `indexedDbCache().saveFiles` rewrote a file only when its `Blob` changed, and the store hands back the same `Blob` when only the name or the type changes: the durable destination got the new name while a restart offline reloaded the old one. The name and type written are now compared too.
- **A journal proof is no longer held pending by a stale copy of the deposits file.** `digestJournalNotary` kept the first copy it read for as long as the tour list did not change; a CDN that served the new tours before the file they folded left every receipt that copy missed pending until the next tour. A copy shorter than what the last tour covers is now trusted for one minute only, so a round still reads the file once, and it never replaces a complete copy a concurrent read brought.
- **The deposits file copy a journal notary keeps never gives way to a shorter one.** A late answer, read for an older tour or racing another read, could replace a longer copy and put receipts back in waiting; and a last line cut short by the transfer counted as a deposit, or failed the whole file as unreadable. The longest copy read is kept, only lines a newline closes count, and a shorter copy is read again once a minute or as soon as a newer tour covers more lines.

## [1.8.40] - 2026-11-25

### Fixed

- **A dropped IndexedDB connection is reopened instead of failing every save until a reload.** WebKit (Safari, and every browser on iOS) drops the connection of a page left in the background without telling it, and every later transaction threw "Connection to Indexed Database server lost". The cache kept that dead connection, so the status stayed on "not yet saved, will retry" for the rest of the session: each retry reached the destination, then failed again on the local bookkeeping. The cache now reopens a lost connection and retries the operation once, and a failed bookkeeping write after an upload that landed no longer counts as an unsent edit.
- **A field removed from an `lww-map` record stays removed.** Removing it dropped its clock, so a merge with a copy that still held the field under an older clock brought the value back, with no concurrent edit at all. A removed field now keeps its clock, marked as removed, and the merge carries that removal on to the next copy. Metadata written before still reads, and an earlier version reading the new metadata already lets the removal win.
- **A household `leave()` that fails to revoke the bulletin or drop the copy keeps the share.** Both failures were swallowed and the membership deleted, so a network error left the invitation or the copy reachable while the share looked ended, with nothing left to retry from. The error is now rethrown and the membership kept: calling `leave()` again finishes it.

## [1.8.39] - 2026-11-10

### Fixed

- **The backup-copy flow keeps a connect started around `remove()` or `cancel()` intact.** `remove()` holds `busy` while it deletes the record, so a `pick()` cannot start a connect whose session the removal would then wipe; a connect cancelled while its record is written no longer resets the screen of the connect that followed.
- **`remove()` stays in charge until it is done, and a failed delete no longer locks the flow.** A `cancel()` during the removal used to lift `busy` and let a `pick()` of the same provider connect, whose session the removal then wiped. A record delete that failed left `busy` set for good and the session in place, so the next boot restored the removed copy; the session is now forgotten either way and the failure is reported in `error`.
- **`reconnect()` retries a destination whose restore failed at boot.** A
  `restoreTarget` that threw or timed out kept the destination's kind on screen
  with no connection behind it, and `reconnect()` answered `false` until a
  reload. It now calls `restoreTarget` again and converges when it answers,
  gives up after the boot deadline instead of hanging, and drops an answer that
  arrives after the destination was detached or replaced.
- **Joining another share from the same wallet keeps the old one until the new
  copy exists.** A copy creation that failed used to leave the previous
  membership already torn down and its copy deleted.
- **A backup-copy connection that answers after `cancel()` or `remove()` attaches
  nothing.** It used to attach the copy the user had walked away from; a
  connection to another provider is also told to forget its session, unless a
  retry of the same provider is still connecting with those session keys.
  A `remove()` that lands while the copy's record is being written no longer
  lets that record survive, so the next boot does not restore a removed copy.
  Nor does a copy connected right after that remove lose its own record to it:
  the record is written one write at a time, and `remove()` resolves once its
  delete has landed. A late answer kept for such a retry is told to forget its
  session when the retry gives up. Of two `reconnect()` calls rebuilding the
  same destination, only the latest installs its answer.
- **Renaming an attachment is saved.** The change detector hashed each file's
  id, type and bytes but not its name, and ran the bytes of one file into the
  header of the next, so a rename alone, or two files re-cut into one with the
  same bytes, was skipped as unchanged. The first save after upgrading writes
  once more, since every digest changes.
- **A synced copy carrying a clock this library never writes is refused.** A
  signed copy holding a clock such as `zzzz|000000|x` read its wall time as
  `NaN`, slipped past the drift bound and won every later comparison, on every
  device that merged it. `merge()` now refuses it with `CLOCK_DRIFT` before any
  state changes.

## [1.8.38] - 2026-11-07

### Fixed

- **A write is stamped whenever its content changes.** The change detector
  kept a 32-bit hash, and two different contents can share one: the second
  write got no clock and could be lost at the next sync. The hash is now 53
  bits. A stamp in the old form still matches unchanged content once and is
  rewritten in place, so an upgrade does not re-stamp every record.
- **A merge keeps a record no clock tracks.** After a migration that renames a
  collection or changes ids, the remote metadata still names the old ones, and
  the merge dropped the migrated records: restored on a blank device, the
  backup came back without them and was then overwritten. A record with
  neither a clock nor a tombstone is now kept and stamped by the next save.
- **Switching to another server or file of the same kind keeps the new
  connection.** The new destination saves its config in the slot the old one
  used, then the switch disconnected the old one, which deleted that slot: after
  a reload, backups stopped. A WebDAV, S3, file or desktop target now forgets
  its config only while the slot still holds its own.
- **A `manual` conflict met on a first converge is reported.** With no shared
  history, the conflict check had nothing to compare against and the conflicts
  the merge found were dropped. Both are now read, each conflict once.
- **A conflict the local side won reaches the journal.** The journal only
  recorded a converge that changed local data, so a concurrent edit that lost to
  the local version vanished without a word.

## [1.8.37] - 2026-11-05

### Fixed

- **A digest journal receipt completes on a later anchored tour.** `complete`
  took the first tour covering the line and waited for that one to reach
  Bitcoin; a tour covers every line before its count, so when the first stayed
  in a calendar while a later one was anchored, the receipt stayed pending for
  good. It now completes on the first covering tour that is anchored.
- **Re-opening the current backup with `replace-local` keeps the edit it just
  saved.** 1.8.36 read the incoming backup before flushing the pending edit to
  it, then loaded that older copy. The read now follows the flush. A backup
  whose body fails to decode raises the store's gate, so no save writes the old
  data into it.
- **`shareFlow` lists again after an engine that threw synchronously.** The
  shared listing was cleared before it was stored, and every later refresh
  reused a settled promise without asking the engine.

## [1.8.36] - 2026-11-04

### Security

- **A share's secrets no longer sit in the clear kv.** The household group
  record - the link key K, the mailbox id, the invitation capability: the
  secrets that ARE the membership - was written to the cache's plain kv, which
  is not sealed, so a dump of the profile read it even with `{ lock: true }`.
  `LocalCache` gains an optional `sealedKv`: a key/value space whose values are
  sealed under the same key as the payload (the device key, or the session
  secret of a locked cache, which `reseal()` rotates along). `indexedDbCache`
  and `memoryCache` provide it; `createHouseholdGroup({ ..., sealedKv:
  cache.sealedKv })` keeps the record there, and a record an earlier version
  left in the clear moves over on first load, its clear copy deleted. Hosts
  that do not pass `sealedKv` keep the previous behaviour.

### Fixed

- **A backup switch reads its new home before letting go of the old one.**
  `attachTarget(t, { strategy: 'replace-local' })` dropped the current
  destination, then downloaded the new one. A failed download or an unreadable
  file left the store on the new destination with the old data, and the next
  sync merged the departed backup into the one being opened. The new backup is
  now read and its header checked first; a failure throws with nothing
  changed.
- **`passkeyUnlock` no longer announces what the device did not keep.** A
  blocked or full storage was swallowed: `enroll()` answered `true` with no
  sealed secret remembered, and the user met the failure at the next unlock.
  `enroll()` now answers `false` when the write is refused, and `forget()`
  answers `true` or `false` (it returned nothing) so a host does not say the
  device unlock is off while the enrolment is still there.
- **`shareFlow` runs one listing at a time.** Two refreshes asked together ran
  two listings; the first to answer cleared `busy`, a revoke could land in
  between, and the second, older answer showed the revoked link as active
  again. Every refresh asked while one is in flight now shares it.
- The README's desktop wiring passes `rename`: without it the backup is
  overwritten in place, and a full disk or a crash mid-write could leave a
  truncated file instead of the last good copy.

## [1.8.35] - 2026-11-03

### Fixed

- The sync engine keeps its clocks, hashes and field stamps in tables without a
  prototype, including after a replica is read back from disk: a record whose
  id, or an `lww-map` field whose name, is `__proto__` is tracked like any
  other instead of reaching `Object.prototype`.
- `putFile(..., { replace: true })` reaches the IndexedDB cache: the cache
  rewrites a known id when it is handed another body for it, so the replaced
  bytes survive a reload instead of the old ones coming back. An unchanged body
  keeps its Blob and is not sealed again.

## [1.8.34] - 2026-11-02

### Fixed

- **A group copy now names its group, under the author's signature.** A member of two groups signs copies for both, and a host storing both could serve one group's copy where the other expected one: the signature was trusted, the data key opened, and the other group's records folded in. `meta.json` now carries the manifest's group id (`group`, SPEC 12.2), the store writes it with every publication and refuses a copy that names another group (`SIGNATURE_INVALID`, on its own target and on every peer). Copies written before the field existed carry none and still open; readers that ignore unknown header fields keep reading the new ones.
- **The local cache no longer keeps attachment names and types in the clear.** `indexedDbCache` seals each file's name and MIME type under the same key as its bytes, `lock: true` included, so a copy of the browser profile no longer reads document titles. Records cached by earlier versions still load, and are sealed the next time the cache is resealed.
- **A throwing `onChange` subscriber no longer loses an edit.** Subscribers are called one by one, the others still run, the save is still scheduled, and the error is rethrown on its own task.
- **`put`, `putAll` and `putFile` keep a copy of what they are given.** Changing the caller's object or byte array afterwards no longer alters the stored record, nor the file stored under the hash of its bytes.
- **An archive whose manifest is valid JSON but not a manifest is refused as `BAD_FORMAT`** before anything is applied, instead of replacing sound collections with unusable ones.

## [1.8.33] - 2026-11-01

### Fixed

- **A Drive search that fails no longer reads as an absent backup.** `findOrCreateOwnFile` and the connect path created an empty namesake when Drive answered with an error; they now raise `TARGET_UNAVAILABLE` (or `AuthExpired` on a 401) and create only after a search that answered.
- **`listBackups` reads every page** of Drive's listing, so backups past the first hundred stay in the chooser.
- **The simple store reopens an S3 destination** after a reload, as it already did for Drive, the file and WebDAV.
- **The simple store reads ids where the merge engine reads them**, nested `sync.ids` paths and `idField` included: an edit no longer adds a second row, and `get` and `remove` find the record. `putAll` keeps one row per id, the last occurrence of a batch winning.
- **`digestJournalNotary` no longer downloads the whole deposits file to find out that nothing has changed.** `complete` read `/empreintes/depots.jsonl` first, on every call and for every pending receipt: a public journal's file lists every deposit of every user (tens of megabytes, growing daily), so an app completing a series of sixty receipts at launch pulled a gigabyte over a phone connection to learn that the day's tour was not anchored yet. It now reads the small tour list first and touches the file only once a tour folded after the deposit is anchored in Bitcoin (a tour that publishes no `instant` is still considered), and one round reads the file once per state of the tour list, not once per receipt. Same receipts, same evidence; a journal that never anchors is never downloaded.

## [1.8.32] - 2026-10-31

### Added

- **`digestJournalNotary` takes a `type`**, sent as `type` with every deposit, for a journal that issues typed receipts and keys them on it (a permit display, where the label is the permit number). Without it the journal answered with its ordinary receipt, and an app that needed the typed one had to post to the journal itself. No type by default: nothing changes for an existing notary.

## [1.8.31] - 2026-10-29

### Fixed

- **`importBackup` reads a backup at the schema that wrote it.** It replaced the data without looking at `schemaVersion`: an older backup was applied unmigrated and the next save stamped it with the current version, so it could never be migrated afterwards. It now runs `migrate` on an older one before replacing anything, and refuses a newer one with `SCHEMA_TOO_NEW`, leaving the data as it was.
- **The desktop file target no longer reads an unreadable file as "no backup yet".** Only a file that does not exist is; a read that fails on an existing file (permission, failing disk) now raises `TARGET_UNAVAILABLE`, where it used to let the next save overwrite the backup.

### Added

- **`DesktopFileBridge.rename`, optional.** When the shell provides it (Tauri's `@tauri-apps/plugin-fs` does), each save is written beside the backup and moved over it, so a full disk or a crash mid-write keeps the last good copy.

## [1.8.30] - 2026-10-23

### Fixed

- **An edit that did not reach the destination is no longer shown as saved.** A transient push failure (offline, 5xx) left `status` at `saved` while the edit lived in this browser alone. The status is now `cache-only` with severity `warn` and the new label key `status.unsent` (`status.unsent.placeless` in the widget packs), until a push succeeds. A scheduled save that fails before the push (the local cache refusing the write) reports the same way instead of only logging.
- **`syncIfStale` retries a deferred push even when the remote has not moved.** It only acted on a remote change, so after a failed push the last edits waited for the next edit or a manual sync; a network return or a focus now sends them.

## [1.8.29] - 2026-10-22

### Fixed

- **A switch that replaces local data no longer drops an edit the home being left never received.** `attachTarget(..., { strategy: 'replace-local' })` pushed the pending edit to the departing destination, ignored a failed push, then loaded the new home over the local cache that held the only copy. It now refuses with `TARGET_WRITE_FAILED` before anything changes; online, the same call goes through.
- **A change marker that cannot be read no longer authorises an overwrite.** A failing `stat()` was read as "the remote has not moved", so the push skipped its converge and could replace another device's write. The push now waits (transient, retried on the next save or sync), and the encryption-management rewrites refuse with `TARGET_WRITE_FAILED`.
- **A password or key change reaches the replicas at once.** `setEncryption`, `setExternalEncryption`, `addEncryptionKey`, `removeEncryptionKey` and `addExternalKey` rewrote the primary only; a replica kept opening under a removed or replaced key until the next ordinary save. A replica that refuses the new bytes lands on its own `state.replicas` entry.
- **A key change that reached the destination is never rolled back.** When the write landed but a local bookkeeping write after it failed (storage full), the store restored the old key in memory while the file already used the new one. The new key is now kept and the bookkeeping failure is logged.

## [1.8.28] - 2026-10-21

### Changed

- **The KDF worker ships Argon2id alone.** `dist/kdf-worker.js` inlined every hash-wasm algorithm (22 WebAssembly modules, 217 kB, about 62 kB brotli) because the worker reached hash-wasm through a dynamic import, which the bundler cannot tree-shake. It now imports `argon2id` statically: two modules, about 28 kB, about 9 kB brotli. Keys are byte-identical; the calling-thread fallback still loads hash-wasm only when a password is used. `npm run worker-size` holds it after every build.

## [1.8.27] - 2026-10-17

### Fixed

- **A save no longer overwrites a remote it saw move but could not download.** When another device had written since the last sync, the pre-push converge downloaded the remote first; a failed download was swallowed and the push went ahead, replacing the other device's changes with a state that never merged them. The push now waits (transient, retried on the next save or sync), and the encryption-management rewrites (`setEncryption`, `addEncryptionKey`, `removeEncryptionKey`, `setExternalEncryption`, `addExternalKey`) refuse with `TARGET_WRITE_FAILED` in the same case.
- **A backup whose `sync.json` is present but damaged is refused as `BAD_FORMAT`** when the store merges it, instead of reading as a foreign backup with no history: that reading skipped the newer-schema gate and let the next push replace the remote. Readers that only want the data (`importSnapshot`) still ignore the sidecar, as the format specifies.
- **A file listed in the manifest without its bytes is `BAD_FORMAT`.** It was rebuilt as an empty file, so a restore looked complete and the next save wrote the loss back. An empty file that is present still reads as empty. An unreadable `selfstore.json` or `meta.json` is `BAD_FORMAT` too, rather than a bare `SyntaxError`.

## [1.8.26] - 2026-10-16

### Added

- **`completePending({ store, notaries })` and `proofsIn(store)` in `selfstore/proof`: the launch-time round no app should have to write.** A notary that anchors its digests finishes a receipt hours after the deposit, so every app keeping proofs needed the same loop: find the incomplete ones, ask the right notary, write back what came back finished. `completePending` does it from the store alone, matching each proof to its notary by name; it writes only the proofs that came back complete, stops asking a notary for the rest of the round once it is unreachable (those proofs stay pending for the next launch), and sets a completion that answers for another digest apart in `refused` without touching the stored receipt. `proofsIn` reads every proof back, oldest deposit first, skipping records that are not proofs, which is what a screen listing a series of dated documents, or a second device rebuilding it, starts from. Nothing changes for code already calling `completeProof`.

## [1.8.25] - 2026-10-15

### Added

- **`selfstore/proof`: show that a document existed on a date without handing it over.** `prove(blob, { notary })` hashes the bytes on the device, deposits only the SHA-256 (and an optional label) with a notary, and keeps the receipt next to the file in the user's own store, under the `proofs` collection; `verify(blob, receipt)` hashes again and compares, so a receipt kept for years still says whether the file in hand is the one that was dated. The notary is an interface - `deposit(hash, label)` returns a receipt, `complete(receipt)` adds what the notary can only give later, through `completeProof()` - because the services that date a digest differ in everything but that shape: some sign at once, some anchor their digests in a daily tree and finish the receipt the next day. A notary answering for another digest or under another name is refused rather than kept, since a receipt that does not name the bytes is worse than none. `rfc3161Notary({ url })` is the first adapter, over any RFC 3161 time-stamping authority: the reply is checked to stamp this digest and to echo this request's nonce, and travels as `evidence.tsr`, which `openssl ts -verify` checks without this library. Two error codes join the contract, `NOTARY_UNAVAILABLE` (retry later) and `NOTARY_REFUSED`; keep the default branch the error contract already asks for.

- **`digestJournalNotary({ url })`, the second notary adapter, over a public digest journal.** Such a journal takes a SHA-256 with no account, publishes it as one line of a deposits file and anchors the file's Merkle root in Bitcoin; the deposit returns the journal's own receipt at once, and `completeProof()` later adds the covering tour, its root, its block, the `.ots` proof and, when the journal stamped the root under RFC 3161, the `.tsr`. A journal that lists the receipt for another digest is refused. The HTTP failure mapping is now shared by both adapters, so a 429 or a 5xx is `NOTARY_UNAVAILABLE` everywhere.

## [1.8.24] - 2026-10-09

### Added

- **`preloadGoogleIdentity()`, so the first Drive click opens its consent.** The consent popup only opens inside the user activation of a click, and on a cold first click `gisDriveAuth` was still downloading Google Identity Services when that activation ran out: the browser blocked the popup and Google answered exactly as if the user had refused, with no trace of why. Apps were injecting the script tag themselves to get around it, which loaded it twice whenever the click came before the tag finished. Call it when the screen holding the Drive button opens; the click then reuses the same load. It contacts Google, so it is exported and never called implicitly. Exported from `selfstore` and `selfstore/advanced`.

### Fixed

- **A Google Identity Services load that failed once no longer fails every later click.** The failed load was kept, so one network blip turned every Drive connect into `GIS failed to load` until the page was reloaded. The failure is now forgotten and its script tag removed, and the next click loads again.

## [1.8.23] - 2026-10-08

### Fixed

- **A replica swapped to another provider forgets its own session.** `detachReplica` drops the engine entry and nothing else, so moving the backup copy from one destination to another left the first provider's credentials on the device with nothing left to ever remove them - `remove()` disconnects, a swap did not. The destination a user has moved away from is the one a local-first copy must not keep. Skipped when the kind is unchanged: the kv keys are per kind, so the new connect has already overwritten them, and disconnecting the old target would delete what the new one now owns, which is the hazard `drive`'s own disconnect already guards against.

## [1.8.22] - 2026-08-21

### Fixed

- **French punctuation is welded to the word before it, in every shipped
  label.** In French a double sign (`:` `;` `?` `!` `»`) is separated from
  the word before it; written with an ordinary space, a line break falls in
  that gap and sends the sign alone to the head of the next line. Twelve
  sentences did that - the forgotten-password warning, the export-mode notice,
  the WebDAV URL help - and they were unreachable from any consuming app: a
  host cannot fix a string it does not own, and its own suite never sees one.
  They now carry U+00A0, written as an escape so the character is legible in
  the source, and never as an HTML entity - widget text reaches the DOM through
  `createTextNode`, which would read the six characters out to the user.
  `src/widgets/typographie.test.ts` holds every French pack to the rule, proves
  its own detector on eleven witnesses, refuses the raw character and the
  entity, and keeps the English packs free of the French space. No key, no
  wording and no API changed; a host that overrides these labels is unaffected.

## [1.8.21] - 2026-08-05

### Added

- **A skill, so an assistant writes selfstore code that runs the first time.**
  Most people meet this library through a coding assistant, and until now the
  only way to hand it the API was for somebody to point at `llms.txt`. A skill
  fires unasked, at the moment the code is written.
  [`skills/selfstore/SKILL.md`](skills/selfstore/SKILL.md) ships in the package,
  so `npm install` puts it on disk at the version installed: copy it into
  `~/.claude/skills/`, or add the repository as a plugin marketplace. It is a
  different document from `llms.txt` rather than a shorter one - the decision
  (is this the right tool at all) and the five things a first integration gets
  wrong, handing over to the reference for everything else. Plain markdown, no
  assistant-specific instruction in the body, so it doubles as an `AGENTS.md`.
- **`npm run skill`, in the gate.** A third copy of an API drifts. It fails when
  the skill calls something that no longer exists in `src`, names a subpath that
  is no longer exported (`selfstore/groups` is documented as withdrawable in a
  minor, so that is not theoretical), or when `.claude-plugin/plugin.json` and
  `package.json` disagree on the version.

- **The Drive side of sharing, in the library: `driveTarget.createCompanion`,
  `.share`, `.unshare`, `.owner` and `.secondary`.** The peer topology - each
  member publishes their own copy and reads the others' - needs five things from
  Drive that the target did not offer: mint a companion file next to the backup,
  publish it on a link, take that back, name whose Drive a copy sits on, and
  write to it. Every app doing this was writing all five again.

  Writing them again was not only repetition. The versions that grew in apps
  throw `new Error('Drive share failed: 403')` - no code, so the store cannot
  tell a lost session from a bad moment and the app cannot word it. These follow
  the same protocol as the rest of the target: `AuthExpiredError` for a genuine
  loss (and only after the stale-token retry), `TARGET_WRITE_FAILED` for a
  refusal, `TARGET_UNAVAILABLE` for a metadata read that did not land.

  `secondary({ auth, kv }, fileId)` exists because `preview(opts, fileId)` was
  the near miss: it binds a target to a given file and its `save()` works, but
  its name says read-only and its `disconnect()` belongs to the primary
  connection - it calls `auth.forget()` and can drop the remembered backup id.
  Right when the user is leaving Drive; catastrophic when they are only dropping
  a shared copy. The new one detaches nothing but itself and carries `kind:
  'drive-companion'`, so a store that persists it never mistakes it for the
  destination. It takes `{ auth, kv }` rather than the target's usual
  `DriveOptions`: a target bound to an id never searches or creates by name, so
  a `fileName` would be a required argument read nowhere - the first caller
  would have had to invent a value to satisfy it.

  What is deliberately NOT here: reading ANOTHER account's link-shared file. The
  `drive.file` scope only sees files this app created or the user picked, so it
  takes either the Google Picker (a gesture per file, plus a third-party script)
  or a relay the app hosts - one of which is a server, and neither is a choice
  this library gets to make for you. `attachPeer` takes whatever `load()` you
  can provide.

- **Files on the simple store: `putFile`, `getFile`, `allFiles`, `removeFile`.**
  Bytes already rode along in every save, backup and merge, but only an app on
  the advanced store could put them there - the facade carried them and offered
  no way in. The gap mattered more than it looked: it is the reason "keep a Yjs
  or Automerge document in the snapshot", which the README has recommended for
  a while, was not something a simple-store app could actually do.

  `putFile` defaults a file's id to the **SHA-256 of its bytes**, and that
  default is the feature. Files merge by a union on their id with no clock to
  order two bodies, so two devices holding DIFFERENT bytes under the SAME id
  lose one of them - silently, since at that level there is nothing to compare
  and no conflict to report. A content id makes the case unreachable: different
  bytes are a different file, and the union keeps both. So an id you name
  yourself is held to the rule it implies - identical bytes are a no-op,
  different bytes throw a TypeError naming the way out - and `{ replace: true }`
  performs it anyway, which is correct for a body only ever written on one
  device and a silent loser as soon as two devices write it.

  That union is also what makes a real CRDT safe to carry: Yjs and Automerge
  updates are commutative and idempotent, so storing each update under its
  content id turns the union INTO the CRDT merge - no device's update is lost
  when the copies meet. `examples/yjs-document.ts` is the complete integration,
  concurrent-edit merging included, still with no server anywhere.

### Fixed

- **`connectS3` was missing from `llms.txt`.** A public method of the simple
  store, absent from the one file whose whole job is to tell an assistant what
  exists - so an assistant reading the reference could not know S3, R2 or MinIO
  were supported at all. Found by writing the skill against the source instead
  of against the reference.

### Changed

- **The WebDAV and S3 destinations now load on the gesture that uses them**, so
  "destinations are opt-in" is true of the shipped bytes and not only of the
  API. It was not: `connectFlow` imported both connectors at module level, and
  every widget is built on that flow, so an app offering Google Drive and a disk
  file - the common shape - shipped the SigV4 request signer and the WebDAV
  client to every visitor. Measured on the built package, the two chunks an app
  like that no longer pulls into its initial graph come to **4.4 KB gzipped**
  (2.7 for S3, 1.7 for WebDAV).

  These two and not all four: Drive and the disk file open a picker or a consent
  popup, and a browser only allows that inside the transient activation of the
  user's click - an `await import()` before the call can spend that activation
  and turn a working button into a silently blocked popup. A WebDAV or S3
  connection is plain fetch behind a form the user already submitted.

  Nothing changes for a caller: same functions, same arguments, same results,
  and a chunk that fails to arrive surfaces as `TARGET_UNAVAILABLE` - the code a
  silent server already produces - rather than as a bare Error. The
  `webdavTarget` and `s3Target` namespaces on `selfstore/advanced` stay static:
  naming one of those IS the opt-in.

- **`selfstore/groups` is now marked EXPERIMENTAL**, and it is the only entry
  that is: its exports may change shape, or be withdrawn, in a MINOR release,
  while every other subpath keeps waiting for a major.

  The reason is evidence rather than doubt about the cryptography. No
  application has shipped that API, so its shape has never been tested by a
  second pair of hands - and it is the most security-sensitive surface in the
  package, where a contract nobody has exercised is a promise rather than a
  fact. A stability promise made on nothing is worth less than an honest
  warning, and this one was being made silently by omission.

  Nothing about the format changes, and nothing an adopter already wrote stops
  working. Group mode is format generation 2, specified in SPEC.md section 12
  with a canonical `group.zip` vector, and it keeps the guarantee every backup
  gets: what any version writes, every later version reads. What is at risk is
  a recompile, never anyone's data. The shared-passphrase mode (recipe 11) is
  unaffected and stays fully covered.

- **PEERS.md placed passwordless groups in "format generation 3"**; they are
  generation 2 (3 is the password-envelope). A wrong generation number in the
  document a reviewer reads to decide whether the author is paying attention.

### Documentation

- **`<selfstore-storage>` now says where it fits, and where it does not.** The
  README offered it as the default way in - "the whole journey in one tag" -
  without mentioning that before a home is chosen it IS the gate, and the gate
  is a full-viewport modal (measured: it covers the page at z-index 280 and
  takes focus). That is right for an app whose data means nothing until the user
  answers, and wrong for a page whose whole point is that you can type first;
  the difference decides the element, and a reader had no way to know it before
  mounting the thing. Both alternatives - `<selfstore-destination>` (the same
  panel, no modal) and `<selfstore-status>` (one line) - are elements this one
  already composes, so choosing them costs nothing. Stated in the element's own
  doc, the README table and `llms.txt`, which now tells an agent not to reach
  for it on a demo or a landing page.

- **The file rules are stated where they can be acted on.** The README's advice
  to embed a CRDT document as a binary file did not say what happens when it is
  done with a stable id, which is data loss with no error. It now does, next to
  the API and the example. The limits section also states plainly that file
  DELETIONS do not propagate (there are no tombstones for files), so a device
  that was offline re-contributes files another device removed - tie a file's
  lifetime to a record and let the record's deletion drive the cleanup.

- **CRYPTO-RATIONALE.md: every cryptographic decision, with the alternative it
  rejected and why.** The project could already prove a great deal about the
  FILE - a normative spec, canonical vectors, an independent Python reader run
  on every change, a published threat model. About the CRYPTOGRAPHY it could
  prove nothing, because the design was written and reviewed by the same
  person, and no document existed that a reviewer could argue with. Reading
  intent out of implementation is work nobody does for free, which made "it
  looks fine" the only affordable review.

  So the rationale states each choice against its alternatives: AES-256-GCM
  over XChaCha20-Poly1305 and AES-GCM-SIV (both better on nonces, both a
  dependency WebCrypto does not carry), Argon2id over PBKDF2 (the one place
  where "only what WebCrypto ships" was overridden, and one of the library's
  three runtime dependencies), HKDF rather than Argon2 for external-key slots
  (stretching a 32-byte passkey PRF output buys nothing), and the age
  recipient model for groups. It also does the arithmetic a reviewer would ask
  for rather than assuming it: random 96-bit nonces under a long-lived data key
  put a collision at roughly 2^-37 after a billion saves.

  Two admissions it makes rather than hides: GCM is not key-committing and the
  multi-slot open path is where that could matter, and the header is
  authenticated only for a reader who already holds the key - so the rule for
  applications is not "the header is unauthenticated" but the sharper "the
  header is not trustworthy at the moment you are tempted to use it". It closes
  with the five places its author would attack first, in order.

- **SECURITY.md said "Pre-1.0"** while the package was at 1.8.20 - the first
  thing a security researcher reads, describing a project that stopped existing
  eight minors ago. It now states the real policy (fixes land on the latest
  published version, out of cadence when severity demands, with `npm deprecate`
  on the vulnerable one since nothing is ever unpublished) and asks explicitly
  for cryptographic review, pointing at the rationale as the entry point.

- A comment in `crypto.ts` credited the AAD binding to "format 5", a generation
  that does not exist. It is generation 3. Wrong in the one layer where a
  reader is deciding whether to trust the author's attention.

- **SECURITY.md and CODE_OF_CONDUCT.md asked people to write to a personal
  mailbox.** The two files a researcher and a contributor read first named an
  individual rather than the project - an address that cannot be delegated,
  rotated, or read by anyone else the day it matters. Both now point at
  `contact@selfstore.dev`, which exists and delivers. The personal address
  stays where it belongs, as the commit author.

### Security

- **A published tag is now immutable, and a release refuses to publish a tag
  that disagrees with the tree.** `--provenance` attests a commit, so an
  attestation that points at a tag anybody with write access can move attests
  nothing - `refs/tags/v*` accepts no update at all, with no bypass.

  Forbidding deletion and force-push was the first attempt, and it is not
  immutability even though it reads like it: "no force-push" blocks a REWIND,
  while walking a release tag FORWARD onto a later commit is a fast-forward and
  goes straight through - and forward is the direction that matters, since
  `main` advances after every release. Measured by trying it rather than by
  reading the setting back, on a real released tag, which moved. The rule that
  closes it is `update`.

  The publish workflow gained the check that belongs in front of the
  one mistake it cannot take back: a version is never unpublished, so a tag
  dispatched by hand whose number is not the number in `package.json` burns
  that number. It also fails now when `NPM_TOKEN` is missing rather than
  warning and exiting green, which hid the case that matters - a revoked token
  making a dispatch report success while nothing reached the registry.

  Private vulnerability reporting is on. `SECURITY.md` has been pointing at
  GitHub's "Report a vulnerability" form since the policy was written, while
  the form was switched off: a reporter following the policy to the letter
  found no way in, and the fallback was to open the public issue the same
  paragraph asks them not to open.

- **A replica whose clock cannot be real is now refused instead of merged.**
  A hybrid logical clock absorbs the highest wall time it sees, so a single
  impossible value did three things at once: it won every last-writer-wins
  comparison from then on, it raised the clock of every replica that merged it
  and of every replica those merged with, and it kept doing so after its author
  was removed from the group. `merge()` now throws `CLOCK_DRIFT` when the
  INCOMING side carries a clock more than five minutes ahead of local time.
  Only the incoming side is checked: a replica that already absorbed a bad
  clock must still be able to merge, or the guard would strand exactly the
  stores it exists to protect. Refusing rather than silently lowering the value
  is deliberate - a clamped clock would leave two replicas each convinced they
  hold the later write. A clock in the PAST is never refused: it cannot be told
  apart from a device that was offline for a week.
- **A replica id no longer falls back to `Math.random`.** `crypto.randomUUID`
  is exposed only in a secure context, so the fallback ran exactly where it was
  least wanted; it now uses `crypto.getRandomValues`, and a platform with no
  WebCrypto at all gets a clear refusal rather than a weak id. Two replicas
  sharing an id lose the tiebreak that makes the order total.

- **The workflows that build, tag and publish this package pin every action to
  a commit SHA**, the gate declares `contents: read` instead of inheriting the
  account default, and the checkout no longer leaves a git credential in the
  runner's config. A moving tag is a mutable dependency: the two workflows that
  carry `id-token: write` for npm provenance and `contents: write` for tagging
  were one repointed tag away from running someone else's code. Nothing in the
  library itself changes.

### Fixed

- **Two orderings that must never be locale-aware now say so.** The static
  analysis on `main` was red on a bare `.sort()` in two places, with the usual
  advice: compare with `localeCompare`. Taking it would have broken both.

  In `sigv4`, the canonical request is defined over header names sorted **by
  code point** - a locale-aware order puts some names elsewhere and produces a
  signature S3 rejects. In `stableStringify`, the key order feeds a hash that
  has to come out identical on every device holding the record; `localeCompare`
  is locale-dependent, so two replicas under different locales would hash one
  unchanged record two ways and each would read the other as an edit. In a sync
  library that is silent data corruption, not a lint warning.

  Both now sort with `byCodePoint`, one exported comparator carrying the reason
  in one place: byte for byte the behaviour the default already had, and no
  longer one helpful "fix" away from being wrong. Its test pins the part that
  matters - that it disagrees with `localeCompare`. The analyser is satisfied
  for the right reason rather than silenced.

- **The two inputs in the demo had no label.** A placeholder is not one - it is
  gone the moment anything is typed, and a screen reader is left announcing an
  unnamed field. Both carry a visually hidden `<label>` now.

- **Dimmed text in the widgets was under the contrast minimum on a light page.**
  `--selfstore-muted` defaults to an alpha over the host's own ink, and 55% of a
  near-black ink composited on white lands at **3.99:1** - below the 4.5:1 that
  WCAG 1.4.3 asks of text. It is not decoration: it words every `sub`, `hint`
  and field label a widget renders, so it is the sentence someone has to read to
  know what a control does. Now 62%, which measures 5.0:1 on a light page and
  6.3:1 on a dark one while still reading a clear step below the main ink. A
  host that sets `--selfstore-muted` itself is unaffected.

  The palette test only ever checked tokens declared as a hex, which is how an
  alpha slipped past it: an alpha says nothing until it is painted over a page.
  It now composites the default over a light page and a dark one and asserts
  both.

## [1.8.20] - 2026-08-01

### Added

- `exportBackup({ plaintext: true })`: a readable copy of a protected store.
  The same ZIP, with `selfstore.json` in the clear, openable by any tool and
  diffable by git.

  "Can I actually get my data out" is an ordinary question, and the only answer
  before was `unprotect()` - which rewrites the destination and leaves the real
  backup unencrypted until the user remembers to undo it. A dangerous price for
  wanting to read what is yours. This changes nothing about the store, its
  password or its destination: the backup that lives on the destination stays
  encrypted, and the default export is untouched.

  Two refusals, both deliberate. While locked, because there is nothing
  readable to write. And outright on a store created with `requireEncryption` -
  that flag means this store never produces cleartext, and an escape hatch
  would make it a lie.

- One register function per widget, so an app stops shipping the widgets it
  never renders. `defineSelfstoreWidgets()` names all nine elements, which is
  exactly what pins them in a bundle: no tree-shaker may drop a class the code
  references. An app showing only a status line paid for the backups manager,
  the share panel and the join screen all the same.

  `defineConnect`, `defineStatus`, `defineShare`, `defineJoin`,
  `defineBackups`, `defineGate`, `defineDestination`, `defineStorage` and
  `defineAccount` each register their own element and, when they compose
  another, the elements they compose - the composition happens by tag name, so
  a missing child would render as an inert unknown element rather than fail
  where anyone could see it.

  Measured on a bundle built from source, brotli: the full barrel is 101.5 kB
  over 39 modules. `defineStatus` alone is **5.1 kB over 5 modules**, and
  `defineAccount` alone 7.0 kB. An app that needs the first-run gate keeps most
  of it (90.9 kB), since the gate builds a connect child and connect carries the
  whole journey - the saving there is the 11 kB of widgets it no longer names.

  `defineSelfstoreWidgets()` is unchanged and still registers all nine, so
  nothing existing moves.

### Changed

- A budget now watches what one edit costs to save. A save rebuilds and
  re-uploads everything, so its cost follows the size of the whole store rather
  than the size of the change: **19 kB at 1 000 records, 163 kB at 10 000**
  (measured 2026-08-01, protected store, one field edited). That is the trade a
  backup-shaped store makes against a delta sync engine, and it is comfortable
  at the sizes real vaults reach - but nothing watched the number, so a change
  to the merge layer could have doubled it and the first to notice would have
  been a user years in.

  The budgets are in bytes, never milliseconds: wall clock on a shared runner
  says more about the neighbours than about this code, and bytes are what a
  connection actually pays. A tripped budget is not automatically a bug, it is a
  change in what every save costs - raise it on purpose with the reason, or find
  what grew.

### Fixed

- Accessibility of the widgets, on four points an audit measured rather than
  guessed.

  **The default severity colors were unreadable as text.** `--selfstore-ok`
  (#16a34a) sat at 3.30:1 on white and `--selfstore-warn` (#d97706) at 3.19:1,
  where WCAG AA asks 4.5:1 for text. They are not decoration: `sev-ok`,
  `sev-warn` and `warn-note` use them as `color`, so the status sentence itself
  failed. Both move one step darker, to 5.02:1, without changing the color
  anyone thinks they see. A test now computes the ratio, so a future palette
  tweak cannot drop below the line quietly.

  **The blocking first-run gate did not hold the keyboard.** It declared
  `role="dialog"` and `aria-modal="true"`, which tells assistive tech it is
  modal and does nothing to the Tab key: a keyboard user tabbed straight out of
  the screen whose purpose is to block, into the application behind it, still
  covered by the gate they were no longer in. Focus that lands outside now comes
  back, and closing the gate hands focus to wherever it was before.

  **Nothing was ever announced.** No widget carried a live region, so a screen
  reader user was never told that a save started, that access expired, or that
  a destination needs reconnecting. `<selfstore-status>` is now a polite live
  region, in all three variants, and every error note carries `role="alert"`.

  **The spinner ignored `prefers-reduced-motion`.** The one animation in the
  library ran an endless rotation during precisely the wait nobody can leave.

## [1.8.19] - 2026-07-31

### Added

- **`selfstore/passkey` - open a store with the device instead of the keyboard.**
  `passkeyUnlock({ appName, salt })` seals a secret you already hold, normally
  the backup password, behind a platform passkey carrying the WebAuthn PRF
  extension, and returns it after a Face / fingerprint / Hello verification.
  The PRF secret never leaves the authenticator and demands user verification,
  so a copy of the browser profile still opens nothing - the property a
  lock-mode cache exists for is preserved, not traded away.

  It does not replace the password. The password keeps opening everything on
  every device; this is a convenience bound to one browser profile on one
  machine, and losing the passkey costs a typed password, never data. A second
  independent key to the data would widen what a stolen device gives away,
  which is the opposite of the point.

  Opt-in by construction: an app that never calls `passkeyUnlock()` has no such
  capability, nothing enables itself, and `forget()` is the way back out.
  Enrolment fails closed where the PRF extension is absent rather than storing
  a blob no key could ever open - so the option is only usable where a real
  secret comes back.

## [1.8.18] - 2026-07-31

### Fixed

- **"Never saved anywhere yet" is no longer said to someone holding the copy
  they wrote this morning.** Without a durable destination the status ignored
  exported copies entirely, so an app that let its user export had to keep a
  memo of its own to avoid the lie - and each one that did keep it in memory,
  where a reload made a stale copy read as current. With a copy on record the
  sentence follows the facts (`status.copy` / `status.copyStale`, the moment
  filled into `{when}`) and the alarm follows too: calm while the copy carries
  everything, amber once it does not. The state stays `cache-only` and the
  gesture stays "choose a destination" - none is attached, and that is what it
  is for.

## [1.8.17] - 2026-07-31

### Added

Two things learned from an app the widgets did NOT fit - one destination, a
password required, and a closed vocabulary. Both are what such an app needs to
mount them at all.

- **A sentence per destination kind**: `status.<state>.<kind>` outranks the
  base wording when a host provides it. A practice says "Fichier a jour" or
  "Serveur a jour" - not the same sentence, because it is not the same object,
  and the file name adds nothing where only one place is possible. One key for
  both forced a choice of which of the two sentences would be wrong. Absent,
  nothing changes.
- **`<selfstore-account trigger="status">`**: the control states the CONDITION
  instead of naming the destination. Naming the place is right when there is a
  choice - it makes local-first visible without opening anything. It says
  nothing where a file is the only thing it could ever be, and then the state -
  saved, unsaved, locked - is the part that changes. The words come from
  `<selfstore-status>`, so a trigger and a menu cannot drift.

## [1.8.16] - 2026-07-31

### Added

- **`<selfstore-status variant="line">`**: one line and a link, for a menu.
  The tinted box belongs to a settings page; inside a 17 rem menu it took
  247 px of a 395 px surface, most of that one sentence wrapping in a column
  sized for an address. The header control now puts anything needing a gesture
  UNDER its card, across the whole menu, on that line.

### Changed

- The download-only mode is called **"Un fichier" / "A file"**, without naming
  the mechanism. A backup is exported, never downloaded, and the extra words
  said nothing the user could act on.

## [1.8.15] - 2026-07-31

### Added

- **`defaultIcons` is public** (`selfstore/widgets`): the neutral destination
  glyphs the widgets fall back to. An app that draws a destination card of its
  own - a chooser, a list of files - was redrawing them, and two drawings of
  one thing drift. They are deliberately not brand marks.

## [1.8.14] - 2026-07-31

### Fixed

- **The download-only mode has a name.** `file-manual` is a mode the store
  itself falls back to on a browser that cannot hold a writable file handle,
  and no pack shipped a name for it - so a panel showed the user the raw key.
- **A change of backup that fails now says so.** The header control let the
  destination go and swallowed any error on the way: the menu closed on a
  gesture that had not happened, which is indistinguishable from a button that
  does nothing - and that is what makes a user press it again. The menu reopens
  carrying the message, where the press was, under `part="account-error"`.

## [1.8.13] - 2026-07-31

### Changed

- **Changing backup is one journey again.** The panel used to run a second
  connect flow inside itself, so the same decision had two mechanics depending
  on which control was pressed - and only one of them could be reached from
  anywhere in the app. It now lets the destination go and stops there, exactly
  as the header control does, and the first-run screen the app already mounts
  asks where to go next. `Change destination` is called `Change backup` in
  English too, since both controls run the same thing.
- **The header menu reads as a menu.** Its items were rendered in the link
  style - underlined, in the muted link colour - which made a two-item menu
  look like four destinations to weigh. They are plain lines of text now, at
  the size a menu uses, and the one that lets a destination go wears the danger
  colour, the same as everywhere else that takes something away.

## [1.8.12] - 2026-07-31

### Added

- **The panel says more, and says it in the order a settings page should.** The
  status leads now - a tinted box carrying a glyph for its severity, where a
  coloured dot made "saved" and "reconnect to continue" look like the same
  notice in two shades - and the destination card follows, carrying an "Active"
  tag, the password-protected tag when it applies, and a line naming who holds
  the backup and how far it reaches (`destination.reach.*`: on all your
  devices, on this device). A destination's name never said its reach, and
  reach is the reason one is picked over another.

### Fixed

- **A connection learns whose it is the first time it hands out a token.**
  Learning the account took an explicit connect, so a backup attached in an
  earlier session - or before the library learned accounts at all - kept a
  destination with no name on it: the panel said "Google Drive" where it could
  say which one, and the offer to reopen that backup had no address to show,
  which is most of what makes it recognisable. It cannot simply be asked at
  start-up: reading the account needs a token, and asking for a token with no
  user gesture behind it opens a popup the browser blocks. So it rides along -
  every token the app obtains, whatever asked for it, teaches it the address at
  no cost, and once known nothing is called again. Applies to a connection
  built from `{ clientId }` and to a `DriveAuth` an app mints itself.

## [1.8.11] - 2026-07-30

### Added

- **`<selfstore-account>`**: the storage control for an app's header - a
  trigger naming where the data goes, and a menu holding exactly two
  decisions: open the settings (the host owns the route; the element emits
  `selfstore-account-settings`) and change backup. It is deliberately short.
  `<selfstore-destination>` offers four gestures, which is right for a settings
  page and wrong for a menu: a header opening onto "export a copy / restore a
  copy / change backup / stop saving here" asks the user to arbitrate between
  four irreversible-looking words before knowing what any of them does.
  Changing backup detaches and stops there, so the first-run screen already on
  the page runs the journey - one connect flow, whether it is the first day or
  a change of mind. The card states who holds the backup and _when_ it was last
  written ("Saved 3 minutes ago", from `Intl` in the page's language, refreshed
  while the menu is open); anything needing attention is handed to
  `<selfstore-status>`, which owns both that wording and the button resolving
  it, rather than being worded a second time. The menu carries its own opaque
  surface (a menu floats over the page, so it cannot borrow a background it
  does not have behind it: `--selfstore-surface`, falling back to the system
  one) and picks the side it hangs from by measuring, so a header that wraps on
  a narrow window does not push it off screen.

### Fixed

- **A property assigned before the element upgraded is no longer undone by an
  attribute in the markup.** `<selfstore-gate armed="false">` with the app
  assigning `armed = true` from its own effect - the ordinary shape, since the
  widget bundle is loaded lazily and the assignment is not - lost the
  assignment the moment the element upgraded: `connectedCallback` read the
  attribute back over it. An app whose bundle happened to load late got no
  first-run screen at all and ran on device-only storage without ever asking,
  and nothing said so. An attribute is a default written by the page; a
  property is a decision taken by the app, and the decision wins. Same for
  `deferrable` and `recommended`, on the gate and on `<selfstore-storage>`.

### Changed

- The destination names (`destination.kind.*`) now live in one module both the
  panel and the header control read. Two screens of one app naming the same
  target differently, each correct on its own, is how a lexicon drifts.

## [1.8.10] - 2026-07-30

### Added

- **`store.backups()`**: the several-backups manager for this store's
  destination, built from its own session. It was the last piece an app still
  assembled by hand - the port over the destination, the naming, and the one
  place it could pick the wrong file id - and the only reason a consumer still
  needed the `DriveAuth` the store had built for itself. Built at most once (two
  managers over one destination would each hold their own idea of which file is
  active), and the backups module is imported on demand, so an app that never
  asks does not carry it.

### Fixed

- A timing test waited a fixed 60 ms for a debounced save and lost that race on
  a loaded machine - red twice in one afternoon with no defect behind it. It
  now waits for the save itself, under a deadline that still fails a save that
  never lands.

## [1.8.9] - 2026-07-30

### Added

- **`<selfstore-storage>`: the whole storage journey in one element.** Mount
  it, assign the store, and that is the integration - it shows the first-run
  screen while there is no home and the destination panel once there is,
  deriving the destinations, the "reopen my backup" card and the account from
  the store itself.

  The pieces already existed; assembling them did not, and the assembly is
  exactly where consumers went wrong - showing the gate while the store was
  still loading, building destinations by hand from the session the store had
  just built, deriving the resume card from data the library was holding. An app
  that mounts this element cannot make any of them. It composes rather than
  redraws: the gate and the panel remain mountable separately, with every knob
  they already had, and `targets` / `manager` / `confirmAction` / `deferrable`
  / `recommended` pass straight through.

- **`store.destinations()`**: what a simple store can offer - Drive first when
  the app configured it, a file always. The rule (no client id, no Drive card)
  and the order were being rediscovered by every consumer, from the very session
  the store had built for itself. An app wanting a different offer still writes
  its own object.

## [1.8.8] - 2026-07-30

### Added

- **`drive: { clientId }` is now the whole Drive wiring.** An app that wanted a
  Drive backup had to build the connection itself, keep exactly one of it (two
  meant two consent screens), decide whether its token survived a reload,
  discover the account and hand it back to Google so the chooser would stop
  appearing - four decisions, each learned as a bug first. Naming the client id
  does all of it. A host that mints its own tokens still passes a `DriveAuth`
  and is unaffected; the two are told apart by shape.

  With that in place the library knows the account, so `store.account` names the
  destination ("Google Drive" is not an address) and `store.resumeOffer()` hands
  a connect flow the "reopen my backup" card, both without a single call going
  out. Consumers were deriving those by hand from data the library already had.

### Fixed

- **The first-run screen no longer appears during boot.** It opened whenever the
  store had no destination - including the second a restore takes - so a
  connected user was asked, at every load, a question they had answered long
  ago. A store that is still loading has no destination YET, which is not the
  same as having none: the gate now waits for `ready`. Every consumer had to
  discover the `armed` property to work around this; none should have needed to.

## [1.8.7] - 2026-07-30

### Added

- **The Drive connection stops asking so often.** A user reported having to
  reconnect at every page refresh, and Google mailing them "access granted"
  each time. Three separate causes, three answers - and one honest limit.

  `gisDriveAuth` gains `persist: 'session'`: the access token is kept in
  `sessionStorage`, so a reload inside the hour reuses it and asks for nothing
  at all. It stays **opt-in** and the default is unchanged, because that token
  is a bearer credential for the `drive.file` scope and putting it in web
  storage is a trade a library must not make on an app's behalf.

  `hint` names the account to re-grant for, so the popup no longer asks which
  one - pass what `driveTarget.account()` remembered; a callback is read at each
  request, for a host that learns the address only after the first connect.

  `reconnect()` now tries **silently before showing the consent screen**. It
  forced `prompt: 'consent'` every time, which re-asks a question already
  answered and is exactly what makes Google mail the user about it. Consent is
  now the fallback, for a grant genuinely missing or withdrawn.

  The limit, written down where the next reader will look: Google's browser
  token flow issues no refresh token (that needs a client secret, so a server),
  and `requestAccessToken` opens a popup even with `prompt: ''` - a popup needs
  a user gesture. So a purely client-side app cannot re-acquire a token on load
  without a click; it can only stop needing one so often. A connection that
  never re-prompts needs a broker holding a refresh token.

### Fixed

- A browser that exposes web storage and throws on read no longer breaks
  getting a token. The guard covered a refusing `sessionStorage` property but
  not a throwing `getItem`, so private-mode policies and some embedded webviews
  would have failed the whole connection over an optimisation. Every touch of
  storage now degrades to memory.

## [1.8.6] - 2026-07-30

### Added

- **The connect journey can offer the destination this device already used.**
  The screen that asks where to save is right exactly once; every visit after
  that - a detached destination, a cleared browser - asked a returning user to
  re-derive a decision the app still had on file. `options.resume` carries that
  memory: a card that goes first, names WHICH backup it reopens, and sits above
  a labelled rule separating "go back to what you had" from "start something
  new". The host supplies the connector, because only the host knows how to
  reach a remembered destination (adopting a known file id rather than
  searching by name); the flow supplies what follows.
  Taking the offer never raises the conflict step, whatever `hasLocalData`
  says. Reopening one's own backup is not a merge question - it is the answer
  to one - and asking it there is asking someone to arbitrate between
  themselves and themselves. The question stays armed for a destination the
  user newly points at, which is the case it was written for.
  New: `flow.resume()`, the `ResumeOffer` type, the `resume-card` and
  `separator` parts, and the `connect.resume` / `connect.or` labels.

## [1.8.5] - 2026-07-30

### Fixed

- The destination panel's gestures can be pruned and addressed one by one. The
  first app to mount it came back with "too many buttons" and could do nothing
  about it: the four gestures shared one anonymous `part` and no label
  convention removed a button, so a host that forbids the device-only state
  still showed "Stop saving here" - a journey it does not offer. An
  empty-string label now removes a gesture (the same convention the headings
  already follow), and each button carries its own part
  (`destination-export`, `destination-restore`, `destination-change`,
  `destination-detach`). Also: "Load a copy" becomes **"Restore a copy"**
  ("Restaurer une copie") - restore says you go BACK to a state, load could
  mean adding, and next to "Export a copy" the pair reads as the round trip it
  is.
- The French widget copy holds to the lexicon it declares. The packs state, in
  a comment above them, that the durable destination is "la sauvegarde" - and
  two strings out of a hundred and sixty-three called it "la destination". The
  same journey asked the user to choose "une sauvegarde" and then reported that
  "cette destination" already held one, implying they were two different
  things. English is unaffected: it distinguishes the two words and keeps them
  distinct, so the merge into one word was made for French and two strings were
  left behind. A test now reads every pack in the directory and holds them to
  the rule - a lexicon stated in a comment drifts one string at a time, and the
  test caught a third occurrence in a widget added the same day.
- The connect widget no longer prescribes a gesture it does not offer. Its
  degraded file mode said "save the file after each change" from a screen that
  renders a status line and no button: the export lives in the status widget,
  so an app mounting only the connect widget left the user with a recurring
  instruction and no way to follow it. It now states the fact - this browser
  cannot keep the file open - and leaves the gesture to the screen that carries
  it. The French also stopped calling the DEGRADED mode "mode fichier", the
  words already used for the healthy file destination.
- The French invitation title no longer agrees in the masculine. "Vous etes
  invite" was the only string in the whole set whose agreement fell on the
  person reading it.

## [1.8.4] - 2026-07-30

### Added

- `<selfstore-destination>`, the gate's counterpart. The gate asks where the
  data should live; this panel states the answer and carries the gestures that
  act on it. It names the destination, the account holding it (`account`, e.g.
  what `driveTarget.account()` returned - a brand name is not an address) and
  whether it is password-protected, and it composes `<selfstore-status>` for the
  state line so one state is never worded twice.

  It **runs** what the engine owns rather than emitting intentions: exporting a
  copy (a closed save dialog claims nothing and clears no nudge) and stopping
  the destination (`detachTarget`, behind the host's `confirmAction`, local data
  untouched). Given `targets` it runs the connect journey in place to change
  destination; without them that button is absent rather than dead. A panel that
  only emitted would have left the same two hundred lines in every app, which is
  the code this widget exists to delete.

  One gesture it cannot run, and the reason is structural rather than a design
  choice: **loading a copy back**. The library holds no records - the app's
  `apply` does, and the engine exposes `exportBlob()` and no import - so that
  one is emitted as `selfstore-destination-action` with `{ action: 'restore' }`
  and the host runs its own import. Two things stay the host's on purpose: the
  words (every label overridable, a pack per language) and the veto on what is
  destructive.

## [1.8.3] - 2026-07-29

### Added

- `driveBackupsHost()` in `selfstore/backups`: the `BackupsHost` port already
  wired over the Drive destination. Every operation the port asks for was
  already exported - list, open-by-id, create, rename, delete, find-or-create
  the personal file - so the only thing standing between an app and
  `<selfstore-backups>` was an adapter, and each app wrote its own. Mounting
  the backups list is now three lines, and the three details that adapter has
  to get right are settled once: `open()` binds a FIXED file id (a connect
  would re-resolve by name and merge two isolated backups), the active id lives
  under the same kv key the connect path reads (or a reload adopts a different
  file than the one on screen), and a lapsed session asks for consent instead
  of raising the reconnect gate.
- `driveTarget.account()` (and the `DriveAccount` type): which Google account
  the current session belongs to. A destination named "Google Drive" is not an
  address - several accounts look alike, and a user who connected the wrong one
  had no way to tell from a brand name. One metadata call, `user` field only,
  allowed by the `drive.file` scope; a destination that will not say answers
  nulls rather than throwing.

## [1.8.2] - 2026-07-29

### Fixed

- Opening another app's backup is now refused and named for what it is, instead
  of prompting for a password. Every backup has always carried its writing app's
  id in the cleartext header; nothing read it. So picking the wrong file taught
  the user their password "does not work" on a file that was never this app's to
  open - and the `deferUnlock` journey went further and silently adopted the
  foreign file as the app's home. The connect flow and the simple store now
  refuse before any password is asked (`FOREIGN_BACKUP`, worded by the widgets
  in every shipped language), and `attachTarget` refuses at the deepest level in
  both directions: `merge`/`replace-local` would pour foreign records into the
  app, `replace-remote`/`wipe` would destroy the other app's backup. A header
  that cannot be read accuses no one: corrupt or unrelated files keep behaving
  exactly as before, and `inspectTarget` now reports the writing app so hosts
  can word the refusal themselves.

- A failed read or write on the browser `file` destination now carries a stable
  error code, like every other destination already did. It threw the browser's
  own `DOMException`, which has no code, so the store's classification put all
  of them in the same default branch: transient, keep retrying. That reading is
  the one that is never true here. A permission the user revoked came back as
  "momentarily unreachable" instead of raising the one-click reconnect gate that
  is the only thing able to re-grant it; and a backup file that had been deleted,
  renamed or left on an unmounted volume was retried forever while the store went
  on reporting the data as saved, because the local write had already succeeded.
  A lost permission is now `AUTH_EXPIRED`, a file that is no longer there is
  `TARGET_GONE`, and anything else stays the retryable code it should always have
  been. `stat()` is deliberately unchanged: a marker nobody can read is still
  "cannot tell", not a failure.

## [1.8.1] - 2026-07-29

### Fixed

- The degraded download-only file mode no longer outlives the browser session
  that caused it. `'file-manual'` records something about the BROWSER - that a
  picker could not deliver a writable file - but it was persisted like a
  property of the data and re-read on every boot without ever asking again. One
  bad session was therefore permanent: a browser that ships the File System
  Access API and refuses it once, a picker called a moment after its activation
  lapsed, and the store stayed in download-on-demand mode on a Chromium
  perfectly able to hold a file, with nothing a user could click to get
  automatic saving back. A new session now re-examines the verdict: where a file
  can be held, the stale claim is dropped and the host can offer a destination
  again. Where the API is genuinely absent, nothing changes - that is not a
  stale verdict, it is the mode.

## [1.8.0] - 2026-07-29

### Added

- The `file` destination now works inside a desktop shell. `useDesktopFiles()`
  takes the shell's filesystem and dialog calls once at start-up, and every
  `file` destination in the library then writes a real path instead of asking
  the browser for a handle. With Tauri v2 that is the two plugin imports and one
  call; nothing else in a host changes, and `file: true` keeps meaning what it
  meant.

  The problem it answers: the File System Access API is Chromium-only, and
  inside a native webview it is usually absent altogether, since macOS and Linux
  shells embed WebKit which never shipped it. So packaging a web app as a
  desktop app used to _lose_ the file mode and fall back to download-on-demand,
  in the one environment where writing a real file is easiest.

  A path also outlives a handle. It survives a restart, an app update and a copy
  of the profile directory, and it carries no permission that has to be granted
  again, so a desktop app reopens on its file with nothing asked of the user
  where the browser needs a click. Writes there are also never reported as a
  lost grant: a full disk or an unplugged volume is transient, and raising the
  reconnect gate would ask someone to re-pick a file that never moved.

  No new runtime dependency: the shell's calls are injected, never imported, so
  a web build carries none of this.

## [1.7.5] - 2026-07-29

### Added

- The connect cards draw a glyph per destination on their own. `icons` was the
  host's job and nothing filled it, so a drop-in screen rendered bare cards and
  every consuming app answered the same way: two image files of its own, copied
  from app to app and drifting. The glyphs are inlined as data URIs, because a
  library that promises the data stays put cannot fetch an image from a third
  party to draw its own screen. They are deliberately NEUTRAL drawings, not
  brand marks: redistributing a provider's trademark inside a public package is
  a different question from an application displaying it to name an integration
  it offers, and a host that has cleared that right still passes its own logo
  through `icons`, which wins.

## [1.7.4] - 2026-07-29

### Fixed

- A property set on a widget BEFORE its class is defined now reaches the
  accessor instead of shadowing it for good. `el.store = handle` on a
  not-yet-defined element writes an own property on the instance; once the
  class is defined that own property answers first, the setter never runs, and
  the widget sits there - shut, or open and empty - without a word in the
  console. Every host that loads `defineSelfstoreWidgets()` lazily hits this: a
  dynamic import, a framework effect, a script at the end of the body. Each
  widget now hands those properties back on connect, so hosts no longer need a
  "widgets are defined" flag to gate their assignments.

## [1.7.3] - 2026-07-29

### Fixed

- A cross-tab lock nobody releases no longer freezes a tab for good. The
  serialized flows (save, pull, forget, detach) run under a Web Lock so two
  tabs never interleave on the shared cache - and a Web Lock belongs to a
  CLIENT, which does not necessarily hand it back when it stops running:
  Firefox keeps the locks of a page it has frozen into its back/forward cache,
  where Chrome refuses to freeze a page holding one. A second tab left open in
  the background could therefore hold `selfstore:<app>` forever, and every flow
  in the live tab queued behind a lock that would never come - no throw, no
  timeout, no signal of any kind. Saving stopped, and every gesture wired to a
  store call became a button that does nothing at all. The wait is now bounded:
  past it the flow goes ahead without the lock, which risks two tabs
  interleaving - what the merge engine is for, and what already happens between
  two devices - rather than a store that never writes again. The bypass is
  reported through `state.lastError` instead of passing in silence.

## [1.7.2] - 2026-07-29

### Fixed

- A published type no longer names a consumer application. The rationale for
  dated download names illustrated its point with one, and that comment
  travels: it is emitted into the shipped `.d.ts`, so every install carried the
  name of an unrelated product. Documentation only - no API or behaviour
  change.

## [1.7.1] - 2026-07-29

### Fixed

- A file picker called outside a user gesture no longer condemns the browser.
  A picker REQUIRES transient activation, and a call made without one throws
  exactly what a browser that ships the picker and refuses it throws - so the
  refusal was recorded against the browser, for the whole session. One
  mistimed call then sent every later save down the manual-download path on a
  Chrome that holds files perfectly well, and nothing ever revised that verdict.
  A throw only says something about the browser when the browser was allowed to
  answer, so the verdict is now conditioned on there having been an activation
  to spend.
- Adopting an existing backup file no longer discards the file when the
  readwrite grant is refused. Raising the grant up front is a courtesy - it
  spares a second prompt on the first save - but it was treated as a condition,
  and it can fail for a reason that has nothing to do with the file: the open
  picker consumes the very activation a permission prompt needs, so a browser
  can answer 'prompt' without ever asking anyone. The journey then read the
  refusal as "no file" and returned to the choice screen silently, which is how
  pointing at your own backup came to look like the app ignoring the click. The
  file is adopted either way: reading works on the grant the picker gave, and a
  write that cannot happen raises the store's own reconnect gate, whose one
  click re-asks from inside a real gesture - the only place it can work.

## [1.7.0] - 2026-07-28

### Added

- Widget copy takes `{placeholders}`, filled from the state. A status that
  cannot name WHERE it saved has to be read twice - the state on one line, the
  destination on another - and that split was imposed by the widget, not by the
  language: every pack was forced into the same "state, then label" order. A
  pack can now write one sentence and put the place where its own grammar wants
  it. A key built around a place carries a `.placeless` twin for the case where a
  target is attached but has no name to give - declared only where it is
  needed, since a key that never mentions a place already answers, so the placeholder itself
  can never reach the screen; an unknown placeholder is left visible rather than
  blanked, because a hole in a sentence reads as a bug nobody can name, while
  the key names it.

### Changed

- The status no longer describes the browser as the PLACE the data lives. It is
  not one: it holds a working copy that a cleared profile takes with it, so
  "only on this device" reads as an address and reassures about something that
  has no durability. The state with no destination now names what is MISSING -
  nothing has been saved out yet - and the saved state says where, by name.
  Both stay overridable per key, as all widget copy is.

## [1.6.9] - 2026-07-26

### Added

- The widgets now carry their own translations. Until now they shipped English
  copy and a `labels` map, so any non-English app had to hand-write a table of
  every string before it could show a screen - a drop-in element that needs
  a translation file first is not drop-in, and each consuming app ended up
  maintaining (and drifting on) its own wording. Each widget now ships a pack
  per language beside its English defaults, and picks the right one from the
  page: the nearest `lang` attribute, else `<html lang>`, else the browser.
  A French app writes nothing at all. French ships first; the resolution order
  is `labels` override, then the page's pack, then English, then the key, so
  an existing host that passes a full map keeps exactly the copy it had, and a
  host that overrides three keys gets those three and translated copy for the
  rest. Packs live next to the widget that uses them, so one key ('the
  destination did not answer', 'the share service did not answer') can read
  differently where it means something different.

## [1.6.8] - 2026-07-26

### Added

- `.verified()` on the backup chain, and `verifyBackup()` standalone: read a
  freshly written backup back before anyone is told it exists, and throw the new
  `VERIFY_FAILED` otherwise. A backup encrypted with a key nobody can reproduce,
  truncated, or built from an empty snapshot looks exactly like a good one -
  right name, right date, plausible size - and the difference only shows up on
  the day of the disaster, when it is too late to make another. The only way to
  know is to open it, and it costs one decrypt of data the app already holds.
  The flag rides in the encode options, so setting it on one link of the chain
  and losing it on the next is not possible.

## [1.6.7] - 2026-07-26

### Fixed

- A backup waiting to be downloaded is a WARNING, not information. The severity
  drives the colour of a pill, and `info` rendered calm next to a button asking
  for a gesture: the colour said all was well while the button said otherwise.
  What has been typed since the last export exists nowhere but that browser.
- `saveToDisk()` dates the name when it falls back to a download. Through a
  handle the app rewrites the same file, so the name stays stable; a download
  never replaces anything and the browser appends " (1)", " (2)" whatever we do.
  The pile forms either way - dated to the minute, it says which one is the
  latest and lets the user step back. `datedName()` is exported for hosts that
  build their own names.

## [1.6.6] - 2026-07-26

### Added

- `storageAdvice()`: whether this browser will keep the local store, and the one
  gesture that changes it. Safari erases script-writable storage after seven
  days of browser use without interaction with the site - it does not
  inconvenience a local-first app, it deletes it. Installing to the Dock or Home
  Screen switches the store to persistent mode, which WebKit exempts from its
  eviction triggers. Reported as an advisory, never a guarantee: WebKit does not
  document that this neutralises the inactivity rule by name. The library ships
  no copy - the host writes the sentence.

### Fixed

- `markDownloaded()` records WHEN. A download is the save on a browser that
  cannot hold a file, so `state.lastSavedAt` moves with it and a host can say
  "saved two hours ago" instead of a bare state word. Every host had to keep its
  own memo of the last export, and one of them kept it in memory - telling the
  user, the next morning, that they had never saved anything.

## [1.6.5] - 2026-07-26

### Added

- `fileTarget.openExisting()` is now public. It was reachable only through the
  connect widget, so a host drawing its own "load a backup" button had no way
  to let the user point at a file AND adopt it as the destination - it could
  read the bytes or attach a file, never both in one gesture.

## [1.6.4] - 2026-07-26

### Added

- `backup(...).encryptedWith(pw).alsoOpenedWith(secret)`: a second secret that
  also opens the backup, typically a recovery code the user prints and puts
  away. A password that lives only in one person's memory is the likeliest way
  a local-first backup dies - nothing can reset it. The envelope has always held
  several key slots; this exposes them where a backup is actually written. Each
  secret wraps the same data key, so either one opens the file and neither can
  be derived from the other. Reading is unchanged: `restore(...).withPassword()`
  already tries every slot.

## [1.6.3] - 2026-07-26

### Fixed

- The form field labels added in 1.6.2 referenced a CSS variable that does not
  exist (`--_muted`), so they rendered at full text colour instead of the muted
  tone every other secondary line uses.

## [1.6.2] - 2026-07-26

### Added

- `fileTarget.isOpenSupported()`: whether this browser can let the user point at
  an EXISTING file. Creating a backup degrades to a download when the picker is
  missing, but adopting an existing one has no fallback, so hosts need to gate
  that gesture separately. `<selfstore-connect>` now uses it instead of testing
  `window` directly, and stops rendering the "open" button on a browser that has
  refused the picker - it used to leave a button that answered nothing.
- New `labelled` and `label` parts on `<selfstore-connect>`, for theming the
  form fields' names.

### Fixed

- A browser that ships the file picker and then refuses to open it no longer
  produces an error the user cannot act on. Some browsers expose
  `showSaveFilePicker` and throw on call unless a flag is turned on, so every
  presence check returns a false positive: the host offered a file destination,
  the click threw, and the connect flow reported a failure. Presence is not
  capability, and the call is the only honest probe - so `isSupported()` now
  answers false once a picker has refused, and both `connectFile()` and the
  connect flow re-ask after a null answer, landing on the same
  download-on-demand mode as a browser without the API. A cancelled dialog is
  untouched: it still means the person changed their mind, not that the browser
  cannot do it.
- `openExisting()` no longer throws on a refused picker either. A permission
  denied on one chosen file is kept apart from a refused picker: the first says
  nothing about the browser, which has just proved that it opens.
- The WebDAV and S3 forms name their fields with a visible label instead of a
  placeholder only. The name vanished at the first keystroke, so anyone who
  paused mid-form had to clear a field to remember what it wanted, and a screen
  reader announced a row of unnamed inputs. A placeholder is a hint, not a label.
- The destination card puts its icon on the title's line. A card carrying its own
  action row is tall, and centering floated the icon in the middle of the text,
  beside no line in particular.

### Tests

- The distinction is pinned on both paths: refused degrades to manual, cancelled
  returns to the offer with no error. Each asserts the picker was actually
  called, so it cannot pass through the "API missing" branch instead. First
  tests on `connectFile()`, which had none. Coverage ratchet raised to
  82.4 / 76.5 / 77.1 / 85.2.

## [1.6.1] - 2026-07-26

### Fixed

- `backup(...).toDisk()` asks WHERE before it encrypts. The save dialog needs
  the transient user activation of the click that led to it, and building an
  encrypted backup outlives that window - Argon2id is deliberately slow. So the
  browser refused the dialog, `saveToDisk` read the refusal as "no picker here"
  and fell through to a download: the user clicked "save", chose nothing, and
  found a file in their downloads folder instead of where they meant to put it.
  Asking first fixes it, and a cancelled dialog now also skips building the
  backup at all rather than encrypting for nothing.
- A picker that refuses for any reason other than cancellation is no longer
  confused with a cancellation: the first still falls back to a download (the
  backup must reach the disk somehow), the second reports false and writes
  nothing.

### Tests

- The order is locked down: the dialog opens before the blob is built, and a
  cancellation builds no blob at all. Both would pass silently under the old
  order, which is why they exist. Coverage ratchet raised to
  81.8 / 75.95 / 76.6 / 84.7.

## [1.6.0] - 2026-07-25

### Changed

- `saveToDisk()`, `backup(...).toDisk()` and `store.downloadBackup()` now
  resolve to a **boolean**: true when bytes were handed to the browser, false
  when the user closed the save dialog. They used to swallow the cancellation
  and resolve as if the file had been written, so a host that stamped "last
  backup: today" afterwards told the user they were covered when no file
  existed - a lie that only surfaces the day the file is needed.
  `downloadBackup()` also keeps the pending-download flag up on a cancellation,
  instead of clearing the very nudge that asks for the missing file. Widening
  `Promise<void>` to `Promise<boolean>` breaks no caller that ignored it.
- `store` is now **idempotent** on `<selfstore-connect>`, `<selfstore-status>`
  and `<selfstore-gate>`: assigning the same handle again does nothing. Hosts
  can therefore assign it straight from a reactive effect and let that effect
  re-run. Before, every assignment rewired the flow, which would drop a journey
  in progress - so hosts invented "wire once" guards, and the obvious guard
  (keyed on the element) then swallowed the real assignment when the store was
  created after the widget was mounted, leaving the widget permanently inert.
  The widget owes the host this, not the other way round.

### Docs

- Recipe 4b: starting over after a forgotten `cacheLock` secret, where the
  ORDER is the whole recipe. Read the backup first (`read()` decrypts into
  memory and touches no storage), and only then clear the sealed cache: doing
  it the other way round loses the cache AND keeps nothing from a file whose
  password turns out not to match.
- Recipe 14 shows the reactive-effect assignment the idempotent setter allows.

### Tests

- `saveToDisk` over an accepting picker, a cancelled one, a picker that fails
  for another reason (falls through to the download), and no picker at all.
- `downloadBackup` on both paths, asserting the pending flag is only cleared
  once bytes are written.
- The two widget regressions: a re-assigned handle leaves a journey in progress
  untouched, and a store arriving after the mount still opens the gate.
  Coverage ratchet raised to 81.7 / 75.9 / 76.4 / 84.6.

## [1.5.0] - 2026-07-25

### Added

- `<selfstore-gate>`: the first-run screen, as a widget. Asking "where should
  this live?" up front is the one screen every consuming app had to build by
  hand, and the hand-rolled version kept getting the same two things wrong:
  it inspected `targetKind` instead of the derived `status.action`, so it
  demanded a new destination while the real problem was a broken connection,
  and it rebuilt its frame on every status tick, which re-appended the connect
  element and silently dropped a journey in progress. The gate opens itself
  while `status.action === 'choose-destination'`, shuts once the store has a
  durable home, and stands still while it is open. `armed` holds it closed
  during an app's boot, `deferrable` offers the honest way out (device-only is
  a working mode, just a fragile one) and emits `selfstore-gate-deferred`, and
  `brand` / `extra` / `footer` slots take the host's own chrome. It forwards
  the connect knobs (`targets`, `options`, `icons`, `recommended`, `advanced`,
  `webdavPresets`) to the child it builds, exposed as `gate.connect`.

### Tests

- The gate's ten cases, including the two regressions it exists to prevent: it
  stays shut over a `reconnect` status (a needs-attention destination outranks
  a missing one), and the connect child keeps its identity across status
  notifications, so a journey in progress survives. Coverage ratchet raised to
  81 / 75.5 / 75.9 / 83.8.

## [1.4.0] - 2026-07-25

### Added

- `LockableCache.reseal(secret)`: change the secret that seals a locked cache,
  in place. Until now "change my password" had no honest implementation for
  `cacheLock` - `unlock()` opens a cache but nothing changed its secret, so an
  app had to wipe and rebuild, which also throws away the durable
  destination's session. `reseal` re-derives the key under a fresh salt and
  rewrites every sealed record (collections and files), encrypting into memory
  first so the new salt and the data it governs land in a single transaction:
  an interrupted change can never leave records that no key opens. Requires
  the cache to be unlocked, since what cannot be read cannot be re-sealed.

### Tests

- First coverage of the sealed IndexedDB cache (`fake-indexeddb`): the first
  secret setting the lock, a wrong secret leaving it shut, a locked read
  refusing rather than answering "empty" (which would invite an app to save
  over real data), `clear()` working without the secret so a forgotten
  passphrase is not a dead end, and the `reseal` guarantees. Coverage ratchet
  raised to 80.7 / 75.4 / 75.6 / 83.5.

## [1.3.0] - 2026-07-25

### Fixed

- A store built with `requireEncryption` could not complete the connect
  journey at all: attaching an empty or plaintext destination went through
  without a password and the store refused it (`ENCRYPTION_REQUIRED`), so
  "create a new backup" always ended on the generic error step. The flow
  now encrypts such a destination with the secret the host supplies (see
  below), which also removes the older workaround of writing a cleartext
  backup and protecting it on a second write - the very first write is
  ciphertext.

### Added

- `ConnectFlowOptions.password`: a secret the host already holds (an app
  passphrase, a derived key), as a value or a lazily-resolved callback. It
  is used only when the journey creates or adopts a backup that is NOT
  already encrypted; a backup that is already encrypted keeps being proven
  through the password step (or adopted locked under `deferUnlock`), so a
  host secret that happens to differ can neither fail the attach nor
  overwrite what it cannot read.

## [1.2.0] - 2026-07-24

### Fixed

- A household join whose announce was lost (a network blip, a relay cold
  start at the exact join moment) no longer strands the joiner silently -
  member on their side, visible to nobody, edits publishing into a copy
  no one folds. The join now retries the announce, then persists an
  `announcePending` flag so EVERY converge keeps announcing (readable
  bulletin or not) until a fresh roster carries the copy.

### Added

- `MembershipInfo.announcePending`: the copy is not in a fresh roster yet;
  the host can show "waiting for the admin to see you" instead of a false
  everything-is-fine.
- `MembershipInfo.stale` + rotated-link detection: when the bulletin is
  fetched but no longer decrypts (the admin re-shared under a fresh key),
  two consecutive reads mark the membership stale so the host can say
  "this share was renewed, ask for a fresh invitation" instead of letting
  the member edit into the void. `ShareBackend.rereadJoined` may now
  resolve the literal `'unreadable'` to feed that verdict; backends that
  keep returning null simply never trigger it.

## [1.1.0] - 2026-07-24

### Added

- `BackupTarget.abortInFlight()` (optional): cut the target's in-flight
  network requests immediately. The built-in Drive, WebDAV and S3 targets
  implement it; `detachTarget()` calls it, so a user's "disconnect" lands
  at once instead of queueing behind a suspended request until its 15-30s
  network deadline - previously the disconnect looked dead on a phone
  whose radio woke up stuck, and only closing the tab recovered.
- `DriveAuth.token()` now also receives `{ signal }`: an app-side token
  broker running its own retry loop can pass it to its fetches and stop
  retrying the moment the target's work is cut. Implementations that
  ignore the option keep working exactly as before.

## [1.0.1] - 2026-07-24

### Fixed

- Boot can no longer hang behind a stalled network wait. A radio waking
  from sleep can suspend a request without ever erroring; every network
  wait of init() (session restore, destination check, boot pull) is now
  bounded to 25 seconds. On a stall the store comes up on the cached
  copy, stays connected, and the next save or sync retries - a stall is
  never treated as an authentication loss.

## [1.0.0] - 2026-07-23

First stable release. One install, three layers:

- **The simple store**: `selfstore(app)` - put/all/remove over named JSON
  collections and binary files, auto-saved to an IndexedDB working copy that
  is sealed at rest under a per-device key. Offline is the normal case.
- **Durable homes**: a disk file, Google Drive, WebDAV or any S3-compatible
  bucket, attached in one call. Everything leaves the device as an
  AES-256-GCM encrypted ZIP (Argon2id-derived keys, 1-8 password or
  external-key slots, tamper-evident header) in an independently specified
  format with committed test vectors and a Python reference reader.
- **Serverless sync and sharing**: deterministic HLC merge between one
  person's devices through the same backup file; read-only peers, mirrors
  and passwordless groups (per-member keys, signed manifests) between
  people. Conflicts are journaled, never silent.

Hardening built in: `requireEncryption`, password policies, `cacheLock`
(memory-only cache key for the most sensitive apps), an optional backup
copy (the same encrypted file also written to a second destination, never
gating the store), typed errors with stable i18n label keys, and a headless
status descriptor plus optional web-component widgets over the
connect/share/join/backups flows.

The public API is frozen under semantic versioning: the nine subpath
entries (`.`, `/advanced`, `/backups`, `/flows`, `/groups`, `/households`,
`/passkey`, `/sync`, `/widgets`) and their exported types are the supported
surface.
Container formats are numbered 1 (plain), 2 (group) and 3 (password
envelope); a reader rejects anything else. Breaking changes wait for a
2.0.0.
