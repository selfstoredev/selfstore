# selfstore

[![ci](https://github.com/selfstoredev/selfstore/actions/workflows/ci.yml/badge.svg)](https://github.com/selfstoredev/selfstore/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/selfstore)](https://www.npmjs.com/package/selfstore)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Back up and restore IndexedDB in the browser, encrypted, in TypeScript.**

**Local-first storage for browser apps, batteries included.** Your data lives
on the user's device, syncs across their devices without a server, and leaves
as a portable backup they actually own, encrypted once you set a password.

```ts
import { selfstore } from 'selfstore';

const store = await selfstore('todo-app');

await store.put('todos', { id: 't1', text: 'ship it' });
store.all('todos');            // [{ id: 't1', text: 'ship it' }]
store.onChange(render);        // local writes AND merges from other devices
```

That is a working app. Saving to IndexedDB, debounced auto-save on every
mutation and the browser sync moments (tab focus, network return, tab hide, a
slow interval) are already wired. There is no schema to declare and no server
to host.

Docs, guides, a live demo and comparisons with the alternatives live on
**[selfstore.dev](https://selfstore.dev)**.

The **[StackBlitz playground](https://stackblitz.com/github/selfstoredev/selfstore/tree/main/examples/playground)**
runs it in a browser tab with nothing installed. It shows notes that survive a
reload, a real file on the disk as their home, and an encrypted ZIP
([source](examples/playground)).

## Going further is one call each

```ts
import { gisDriveAuth } from 'selfstore';

// Multi-device sync: connect ONE destination the USER owns.
const outcome = await store.connectDrive(gisDriveAuth({ clientId })); // Google Drive
// or: await store.connectFile();   // a file on disk (Chromium, or any desktop shell)
// or: await store.connectWebdav({ url, username, password: appPassword }); // Nextcloud & friends

// End-to-end encryption of everything that leaves the device. It needs the
// connected destination: without one, protect() throws NOT_CONNECTED.
if (outcome !== 'cancelled') {
  await store.protect('a passphrase the user chose');
}

// A portable .zip the user can walk away with, encrypted while protected. False
// when they closed the save dialog - nothing was written, so do not tell them
// they are covered.
const saved = await store.downloadBackup();
```

**Without a password, the destination receives a plain ZIP that whoever holds it
can read.** To never write one, pass the password on the connect itself:
`connectFile({ password })` encrypts a new destination from its first write.

`connectDrive`, `connectFile` and `connectWebdav` each resolve to what
happened:

| Result | What happened |
|---|---|
| `'merged'` | The destination already held data. Both sides were folded together, nothing lost. |
| `'started'` | The destination was empty. This device's data now lives there. |
| `'cancelled'` | The user closed the picker. |
| `'manual'` | No File System Access here. Offer `downloadBackup()` instead; the password given to `connectFile()` or `protect()` encrypts it. |

If the destination holds an encrypted backup and no password was given, the call throws
`PASSWORD_REQUIRED` BEFORE touching anything, so you can prompt and retry. A wrong
password throws `DECRYPT_FAILED`, just as early. A password given for a backup that is
not encrypted throws `UNEXPECTEDLY_UNENCRYPTED`: connect without it, then call `protect()`.

### Packaging as a desktop app

The File System Access API is Chromium-only, and inside a native webview it is
usually absent altogether. macOS and Linux shells embed WebKit, which never
shipped it. So wrapping a web app as a desktop app would _lose_ the file mode,
in the environment where writing a real file is easiest. Hand the shell's own
calls over once and it comes back, on a real path:

```ts
import { readFile, writeFile, rename, stat, exists } from '@tauri-apps/plugin-fs';
import { save, open } from '@tauri-apps/plugin-dialog';
import { useDesktopFiles } from 'selfstore';

useDesktopFiles({ readFile, writeFile, rename, stat, exists, save, open });
```

`rename` makes a save safe. selfstore writes the backup beside the previous
one and moves it over, so a full disk or a crash mid-write leaves the last good
copy whole. Without `rename`, selfstore overwrites the file in place.

That is the whole integration. `connectFile()`, `file: true` in the connect
flow and the widgets all keep meaning what they meant, and now write a path.
The path outlives the session, so the app reopens on its file with nothing
asked of the user, where the browser needs a click to re-grant. You inject
the calls instead of importing them, so a web build carries no desktop
dependency.

## The one rule

Records need a non-empty **string `id`**, because the multi-device merge keys
on it. `put()` enforces it immediately with a clear error instead of letting
the record silently never sync. A different field name is one option away:

```ts
import { selfstore } from 'selfstore';

const store = await selfstore('crm', { sync: { ids: { contacts: 'uuid' } } });
```

Everything else about your records is your business. They go in and come out
as plain JSON, with no proxies, no injected fields and no ORM.

## Files

Bytes ride in the same store, the same backup and the same merge:

```ts
const id = await store.putFile({ bytes, name: 'scan.pdf', mime: 'application/pdf' });
store.getFile(id);   // { id, name, mime, bytes }
store.allFiles();    // every file
await store.removeFile(id);
```

The id defaults to the SHA-256 of the bytes, and that default is load
bearing. The merge takes the union of files by id, with no clock to order two
bodies. When two devices hold DIFFERENT bytes under the SAME id, it keeps one
and silently drops the other, because at that level there is nothing to compare
and nothing to report. A content id makes that impossible. Different bytes are
a different file, and the union keeps both.

So `putFile` refuses different bytes under an id you named, and identical bytes
are a no-op. `{ replace: true }` says you meant it. That is correct for a body
only ever written on one device, and a silent loser as soon as two devices
write it.

That union is also what makes a CRDT safe to carry here. Yjs and Automerge
updates are commutative and idempotent, so storing each update under its
content id turns the union INTO the CRDT merge. The copies meet without losing
any device's update, and folding them is the entire read path.
`examples/yjs-document.ts` is a complete, type-checked integration with real
concurrent-edit merging and still no server.

## Proving a document existed, without handing it over

`selfstore/proof` dates a document by its SHA-256 alone. It hashes the bytes on
the device and sends only the digest to a notary. The receipt that comes back
sits next to the file, in the same store and the same backup:

```ts
import { prove, verify, rfc3161Notary, PROOFS } from 'selfstore/proof';

const notary = rfc3161Notary({ url: 'https://your-tsa.example/tsr' });
const file = await store.putFile({ bytes, name: 'inventory.pdf', mime: 'application/pdf' });

const proof = await prove(bytes, { notary, label: 'inventory', store, file });
store.get(PROOFS, file);                     // the receipt, next to its file

const { matches } = await verify(bytes, proof); // false the moment one byte moves
```

A notary is an interface, so any service that dates digests plugs in:

```ts
interface Notary {
  readonly name: string;
  deposit(hash: string, label?: string): Promise<Receipt>; // a receipt now
  complete(receipt: Receipt): Promise<Receipt>;            // what it adds later
}
```

`deposit` sees the digest and the label, never the bytes. Keep the label a
type (`inventory`, `invoice`), never a name or a piece of the content. A
notary that anchors its digests later - in a daily tree, in a public ledger -
answers `complete: false` and fills the receipt in on `completeProof()` the
next day. selfstore refuses a receipt that answers for another digest, or in
another notary's name, with `NOTARY_REFUSED`. A notary that cannot be reached
gives `NOTARY_UNAVAILABLE`.

`rfc3161Notary` is the first adapter, over any RFC 3161 time-stamping
authority. The authority signs the digest and its own time in one token, so
the receipt is complete on deposit. The token travels as `evidence.tsr`
(base64), and `timestampReplyOf(receipt)` gives back the `.tsr` bytes.
`openssl ts -verify -data <file> -in <file>.tsr -CAfile <authority CA>` checks
it without this library. Most public authorities send no CORS headers, so in a
browser, point `url` at a relay you run, or pass your own `fetch`.

`digestJournalNotary` is the second, over a public digest journal. Such a
service writes each deposited SHA-256 as one line of a public file, folds the
file into a Merkle tree and anchors its root in Bitcoin with OpenTimestamps.
The deposit answers at once with the journal's own receipt
(`evidence.receipt`, the JSON its verifier reads) and `complete: false`. A
later `completeProof()` finds the first tour covering the line. Once that tour
is in Bitcoin, it adds `tour`, `root`, `block` and the `.ots` proof, plus the
`.tsr` when the journal stamped that root under RFC 3161 (both base64). The
protocol it speaks is at the top of `src/proof/journal.ts`. A journal that
issues typed receipts takes the type as an option of the notary
(`digestJournalNotary({ url, type: 'affichage' })`), sent with every deposit.

```ts
import { completeProof, digestJournalNotary, prove } from 'selfstore/proof';

const notary = digestJournalNotary({ url: 'https://journal.example' });
const proof = await prove(bytes, { notary, label: 'inventory', store, file });
// the next day, or at the next launch
const done = await completeProof(proof, { notary, store });
```

An app does not track which receipts are still waiting, because the store
already knows. At launch, `completePending` asks each notary for the incomplete
proofs it issued and writes back only those that came back complete.
`proofsIn(store)` reads every proof back, oldest deposit first, to list a series or rebuild a
screen on another device.

```ts
import { completePending, proofsIn } from 'selfstore/proof';

const { completed, pending, refused } = await completePending({ store, notaries: [notary] });
for (const proof of proofsIn(store)) show(proof.file, proof.depositedAt, proof.complete);
```

`completePending` does not ask an unreachable notary again in the same round,
and its proofs stay pending for the next launch. A completion answering for
another digest goes into `refused` and never overwrites the receipt.

`verify` proves the bytes are the ones the receipt names. The notary's
evidence, checked with the notary's own verifier, proves the receipt is
genuine.

## Status and errors are headless

The store never ships UI copy. Its status descriptor, `store.status`, carries
a `severity`, an optional `action` and a stable `labelKey` like
`status.saved`. Its typed errors, `store.error`, carry `{ code, labelKey }`
with keys like `error.authExpired`. You map the keys to your own wording and
language. The raw English `message` is for logs only.

```ts
store.subscribe(() => statusBar.textContent = t(store.status.labelKey));
```

Transient trouble (offline, a cold-started backend, a 5xx) never raises a
scary reconnect dialog. The edit stays safe in the local cache, and the next
save or sync retries. Only a GENUINE loss of access (token revoked, permission
withdrawn) surfaces as `AUTH_EXPIRED` with a `reconnect` action.

| Code | Meaning |
|---|---|
| `BAD_FORMAT` | Not a backup file, or corrupt framing. |
| `UNSUPPORTED_VERSION` | Written by a newer format generation, cipher or KDF. |
| `PASSWORD_REQUIRED` | Encrypted backup opened without a password. |
| `DECRYPT_FAILED` | Wrong password, or tampered/corrupt ciphertext. |
| `TOO_LARGE` | An archive entry exceeds the zip-bomb guard (512 MiB). |
| `AUTH_EXPIRED` | Access to the destination genuinely lost; a user gesture reconnects. |
| `TARGET_UNAVAILABLE` | Transient: offline, cold start, 5xx. Retried automatically. |
| `TARGET_WRITE_FAILED` | The destination refused or failed the write (non-auth). |
| `NOT_CONNECTED` | The target has no connected destination. |
| `ENCRYPTION_REQUIRED` | `requireEncryption` is set: a plaintext attach, backup or export is refused. |
| `WEAK_PASSWORD` | The password fails the store's `passwordPolicy`. |
| `UNEXPECTEDLY_UNENCRYPTED` | Downgrade guard: expected encrypted, found plaintext. |
| `SCHEMA_TOO_NEW` | Data written by a newer app schema; update the app to sync. |

Branch on `err.code`, never parse messages. A minor release may ADD new codes,
so keep a `default` branch in exhaustive switches.

## Backup files, on their own

The backup is a real ZIP, specified independently of this library in
[SPEC.md](./SPEC.md), with a small Python reference reader and canonical test
vectors. Unencrypted, it opens in any archive tool. Encrypted, it is still a
valid ZIP holding the AES-256-GCM ciphertext, the cleartext parameters and a
readme. Working with backup FILES needs no store:

```ts
import { backup, restore, changePassword } from 'selfstore';

// Write: fluent and STAGED - an illegal order does not compile.
const blob = await backup({ collections: { notes }, files: [] })
  .as('my-app', '1.2.0')
  .encryptedWith(password)  // omit for a plain, browsable ZIP
  .withReadme('Import this file into MyApp with your password.')
  .toBlob();                // or .toBytes(), or .toDisk('my-backup.zip')

// Read
const meta = await restore(file).meta();          // cleartext, no password needed
if (await restore(file).isEncrypted()) { /* ask the user */ }
const snap = await restore(file).withPassword(password).read();

// Rotate, add or remove the password
const rekeyed = await changePassword(blob, { from: 'old', to: 'new' });
```

## The deeper layers, when you need more

The package root stays small on purpose. The machinery underneath is public
too, as subpaths of the same install:

| Import | What it is | Reach for it when |
|---|---|---|
| `selfstore` | the simple store + backup files | almost always: start here |
| `selfstore/flows` | the user journeys (connect a destination, share panel, join an invitation) as headless, tested state machines | you are building the connect/share/join UI and want the ordering and failure rules - one popup per gesture, password proven before attach, merge by default - already right |
| `selfstore/widgets` | the same journeys as drop-in web components (`<selfstore-storage>` for the whole journey in one tag - it opens on a **full-screen first-run gate**, so reach for `<selfstore-destination>` or `<selfstore-status>` instead on a page that must work before the user answers; also `<selfstore-connect>`, `<selfstore-gate>`, `<selfstore-account>`, `<selfstore-share>`, `<selfstore-join>` on their own) - framework-free, themable via CSS custom properties and `::part()`, reworded/localized via a `labels` map | you want the screens ready-made and your app's look on top |
| `selfstore/advanced` | the pull-model store (`createLocalStore`), custom `BackupTarget`s, caches, headless status derivation, functional codec | your state lives in its own reactive model (Svelte runes, Redux), or you are writing a destination (S3, your KV...) |
| `selfstore/groups` **(experimental)** | passwordless group encryption: per-member identities, sealed envelopes, signed membership manifests | several PEOPLE share one encrypted store without a shared password ([PEERS.md](./PEERS.md)) - see [Stability](#stability) for what experimental costs you |
| `selfstore/proof` | proof of existence: `prove()` hashes on the device and deposits the digest with a notary, `verify()` re-checks, `rfc3161Notary` and `digestJournalNotary` are ready adapters | a user must be able to show a document existed on a date, without the document leaving their device |
| `selfstore/sync` | the bare merge engine (HLC + per-collection strategies, no CRDT runtime) | you only want the algorithm inside your own persistence ([SYNC docs in SPEC.md](./SPEC.md)) |

`store.advanced` on the simple store IS the `selfstore/advanced` store, the
same instance. So you can start simple, reach down for one advanced call
(`attachPeer`, `setGroup`, a custom target) and keep the rest.

```ts
import { createLocalStore, indexedDbCache } from 'selfstore/advanced';

const store = createLocalStore({
  app: 'my-app',
  schemaVersion: 1,
  gather: () => state.toSnapshot(),   // YOUR app owns the data
  apply: (snap) => state.load(snap),
  cache: indexedDbCache('my-app')
});
await store.init();
onEveryChange(store.schedule);
```

## Local-first, demonstrably

selfstore exists so an app can *prove* its local-first claims instead of
asserting them:

- **No server anywhere in the loop.** Save, backup, restore and merge all run
  in the browser. There is nothing to host.
- **The user owns a real file.** See "Backup files" above. It is a documented
  ZIP, readable by anything that follows the spec.
- **Encrypted on the device and beyond it.** The local cache is sealed at rest
  under a per-device key (see "Security model" below). Once a password is set,
  everything that goes to a file or the cloud is end-to-end encrypted; without
  one, it is a plain ZIP. The cipher is AES-256-GCM over an Argon2id-derived
  key, with parameters stored per file so old backups keep decrypting when
  defaults improve.
- **Offline is the normal case.** The working copy is IndexedDB, and durable
  homes and merges catch up whenever the device is back online.
- **Leaving is easy.** The format is stable across generations, so a file
  written years ago by another app still reads.

## Multi-device merge, no CRDT runtime

A Hybrid Logical Clock plus pluggable per-collection strategies converge two
replicas deterministically, while your objects stay plain JSON. The default
fits most apps. It keys records by `id`, lets the later edit per record win,
and propagates deletes as tombstones.
You tune it per collection with `sync: { strategies }`:

| Strategy | Semantics |
|---|---|
| `lww-set` | records keyed by id; later write per id wins; deletes tombstoned |
| `lww-map` | field-by-field merge: concurrent edits to different fields both survive; same field goes to the later clock; deletes stay record-level |
| `grow-set` | append-only, entries immutable per id; union, never a conflict |
| `lww-register` | a single value; later write wins |
| `manual` | surface concurrent same-id edits (via `MergeResult.conflicts`) instead of resolving |

Seeded fuzz tests hold the guarantees. Every two-way merge is symmetric and
idempotent, and `lww-set` and `grow-set`, used within their contracts, are also
order-independent across replicas.

LWW resolves a concurrent same-record (or same-field) edit by KEEPING THE LATER
CLOCK. The losing value shows up in the sync journal's conflicts and is never
merged. In `lww-map`, a record deleted on one replica while another edits one
of its fields resurrects with the surviving side's fields only. Change
detection hashes content with 32-bit FNV-1a, so a collision (~2^-32 per edit)
would miss an edit. If you cannot afford to lose a concurrent edit, keep a real
CRDT document (Yjs/Automerge) and let the store carry it, as "Files" above
shows with `examples/yjs-document.ts`.

Two devices can save to the same destination at the same moment. The later write
then replaces the file, which misses the earlier device's edit for a while. That
device still holds the edit: its next save or sync sees that the file moved,
merges both sides and writes the result back.

## Sharing between people with peers

Several people can share a store WITHOUT anyone granting write access. Each
member publishes their own copy on their own storage, shares it read-only, and
attaches the other members' links as peers
(`store.advanced.attachPeer(source)`). Every converge folds each peer's copy in
as one more replica and publishes the merged state back. Each file has one
writer, which rules out write races. Copies converge to the union, so every
member is a full backup of the group. Gossip is transitive, and a star around
one member is enough. The store records peer problems per peer on
`state.peers`, and they never gate your own saves.

On Google Drive, `driveTarget` in `selfstore/advanced` does the file work that
topology needs. `createCompanion` mints a copy file next to the backup. `share`
and `unshare` publish it on a link and take it back. `owner` says whose Drive a
copy lives on. `secondary({ auth, kv }, fileId)` is a read-write target over
that copy, with its own lifecycle. Dropping a shared copy leaves the user's
real backup and their Drive session alone, where `preview`'s `disconnect` would
end both. Every failure carries a code, so a refused grant and a lost session read
differently.

```ts
import { driveTarget } from 'selfstore/advanced';

const { fileId } = await driveTarget.createCompanion({ auth, fileName: 'my copy.zip' });
await driveTarget.share({ auth, fileId });                 // link-readable, ciphertext only
await store.advanced.attachMirror(driveTarget.secondary({ auth, kv }, fileId),
                                  { password: linkKey });  // republished on every save
```

Add `exclude: { collections: ['secrets'], fields: { accounts: ['token'] } }` to keep
data out of that copy. Everything else, attached files included, reaches every reader.

READING another member's copy stays your job. The `drive.file` scope only sees
files this app created or the user picked. Fetching someone else's link-shared
file needs either the Google Picker (a gesture per file, plus a third-party
script) or a relay you host. Both are app decisions, and one of them is a
server. `attachPeer` takes whatever `load()` you can provide.

Group crypto has two options. The first is ONE shared passphrase, exchanged
once out of band. The second is passwordless groups (`selfstore/groups`,
experimental, see [Stability](#stability)). Each member holds a keypair. The
author signs every copy with Ed25519 and seals it per recipient (X25519
envelopes). An admin-signed manifest with rollback protection governs
membership. [PEERS.md](./PEERS.md) holds the full model, the failure table and
the operational notes, and [THREAT-MODEL.md](./THREAT-MODEL.md) the trust
analysis.

## Destinations

Four destinations are built in. A **disk file** uses File System Access, needs
truly zero backend and runs on Chromium. **Google Drive** takes a `DriveAuth`.
`gisDriveAuth` is the client-only reference, with occasional re-consent, and a
tiny refresh-token broker buys "connected for good". **WebDAV** covers Nextcloud and friends, with
credentials sealed at rest under a non-extractable device key.
**S3-compatible buckets** cover Amazon S3, Cloudflare R2, Backblaze B2 and
MinIO. The browser signs each request with SigV4 itself, with no vendor SDK,
and the secret is sealed at rest like the WebDAV credentials.

With a password, each of them holds only ciphertext and a small cleartext header.
Without one, each holds a plain ZIP its operator can read. `requireEncryption`
refuses the second case.

To add your own, implement `BackupTarget { kind / save / load / isReady / reconnect /
disconnect }` from `selfstore/advanced` with any `kind` string (say `'ipfs'`)
and hand it to `store.connectTarget(...)`. Signal a genuine loss of access by
throwing `AuthExpiredError`. The store treats anything else you throw as
transient and retries it. `examples/custom-target.ts` is a complete one in ~30 lines.

> A disk file needs no backend. Drive client-only needs no backend either, but
> re-consents roughly hourly (third-party cookies). A permanent Drive
> connection needs a small refresh-token broker. WebDAV and S3 need only a CORS
> rule on the server or bucket for your app origin.

WebDAV and S3 load on the gesture that opens them. An app offering only Drive
and a disk file never ships the SigV4 signer or the WebDAV client, which would
otherwise add 4.4 KB gzipped. Drive and the disk file stay eager on purpose.
Both open a picker inside the transient activation of the user's click, and an
`await import()` can spend it.

`store.addReplica(target)` keeps a SECOND destination in sync with the same
backup, for example Drive as the primary and an S3 bucket as the synced copy.
Losing one home then never loses the data. For locked-down deployments,
`createLocalStore({ requireEncryption, passwordPolicy })` refuses a plaintext
backup and a weak password in the engine itself, below the UI. Offer only
`webdav` and `s3` in the connect widget and leave out the share and join
widgets, and the app stays on the user's own storage with no sharing surface at
all.

## Framework bindings

`store.subscribe(fn)` plus reading state is the whole contract, and the state
snapshot is referentially stable between changes. Every framework binds in a
few lines, so there is deliberately NO adapter package to install:

```ts
// React. The THIRD argument matters: without it useSyncExternalStore throws
// during SSR (Next, Remix...).
import { useSyncExternalStore } from 'react';
const s = useSyncExternalStore(store.subscribe, () => store.state, () => store.state);

// Svelte (3, 4 and 5). The store contract is structural - this object IS a
// readable, no svelte import needed; use it as $persistence in components.
const persistence = {
  subscribe(run: (s: typeof store.state) => void) {
    run(store.state);
    return store.subscribe(() => run(store.state));
  }
};

// Vue, Solid, anything else: subscribe on mount, read store.state, call the
// returned unsubscriber on unmount.
```

## Security model

- Confidentiality and integrity come from AES-256-GCM. A wrong password, a
  flipped ciphertext byte or altered KDF/IV parameters all fail decryption.
  There is no partially-valid read.
- The KDF is Argon2id (memory-hard), 46 MiB / 3 passes by default, parameters
  stored per file. It runs in a Web Worker (shipped as
  `selfstore/kdf-worker`), falling back to the main thread with byte-identical
  results wherever workers cannot load.
- The header fields (`app`, `appVersion`, `createdAt`) are cleartext. Changing
  one in an encrypted file makes it fail to open (`DECRYPT_FAILED`, or
  `SIGNATURE_INVALID` for a group copy). But `meta()` reads them before any
  check, and a plain backup has none, so never base a security decision on them.
- Passwords are JavaScript strings, and the platform gives no way to zeroize
  them.
  Derived keys are non-extractable WebCrypto keys.
- Decompression is guarded. selfstore refuses any archive entry declaring more
  than 512 MiB before inflation (`TOO_LARGE`), and rejects a backup declaring
  absurd Argon2id parameters before the KDF runs.
- selfstore refuses WebDAV Basic-auth credentials and S3 requests over plain
  http, loopback aside.
- The local IndexedDB cache is sealed at rest. The collections snapshot and file
  blobs are AES-256-GCM-encrypted under a non-extractable per-device key (only
  the small sync bookkeeping stays in the clear). Defense-in-depth against
  disk forensics and partial exfiltration, not against a full-profile copy or
  code in the origin - see T13 in the threat model.
- For ultra-sensitive data, `cacheLock` seals that cache under a key held in
  memory only (a password, or an app key such as a passkey PRF), never on disk,
  so even a full-profile copy cannot read it. One unlock per session -
  `cacheLock` on the simple facade, or `indexedDbCache(name, { lock: true })` at
  the store layer. Still bounded by the origin (unlocked, code in the page
  decrypts). A forgotten secret is unrecoverable by design, so give your users
  a way out. `indexedDbCache(name, { lock: true }).clear()` needs no key and
  abandons the sealed cache. They can then start again from a backup file or
  from scratch. Throwing from the
  `cacheLock` callback aborts the boot and hands control back to you, which
  is where that offer belongs. Read the backup BEFORE you clear anything -
  recipe 4b spells out why that order is the difference between a recovery
  and a second loss.
- For sensitive deployments, `requireEncryption` refuses to write or export a
  plaintext backup, and `passwordPolicy` refuses a password weaker than a length
  or character-class rule. The store enforces both, so the app cannot forget to
  check.
- The full analysis - assets, trust boundaries, threats and explicit non-goals
  (XSS, rollback replay, metadata) - is in [THREAT-MODEL.md](./THREAT-MODEL.md).
- WHY each of those choices, with the alternative it rejected and where its
  author would attack it first, is in
  [CRYPTO-RATIONALE.md](./CRYPTO-RATIONALE.md). It is written to be argued
  with. Review is wanted, and a case that a decision is wrong is worth more here than
  a bug report.

## When not to use selfstore

Everything fits in memory. Backups are measured in MB, not GB, and there is
no streaming path and no delta sync, so every converge ships the whole state.
The merge targets one person's devices and small groups, not real-time
collaboration. For that, use a CRDT library. There is no undo or history. An
LWW overwrite is final locally, so keep dated backup copies if you want time
travel (`backup(...).toDisk()` makes that a one-liner). And it is a browser
library. Node >= 20 works for tests, but the client is the point.

Multi-tab coordination is data-only. Connections and mode switches apply to
other tabs on reload, and `multiTab: false` opts out. Deletion tombstones grow
unless you opt in to compaction with `tombstoneHorizonMs` on the advanced
store, which is safe only if the horizon exceeds the longest a device stays
offline. Binary files merge by id union, and their DELETIONS do not propagate
because files carry no tombstones. A device that was offline re-contributes
files another device removed, so tie a file's lifetime to a record and let the
record's deletion drive the cleanup. In Vite DEV, if
the KDF worker 404s under dependency pre-bundling,
add `optimizeDeps: { exclude: ['selfstore'] }`.

## Testing your integration

The simple store already runs in plain Node or vitest with no browser and no
mocks. Without IndexedDB it lands on an in-memory cache.
`await selfstore('app', { cache: memoryCache() })`, with the cache from
`selfstore/advanced`, makes the sharing explicit, and two stores over one
`memoryCache()` simulate a reopen. A ~15-line in-memory `BackupTarget` holding
a Blob variable runs the whole loop from save to restore. selfstore tests
itself exactly this way.

## For AI agents

A **skill** ships in the package, so it is on disk at the version installed and
fires when an assistant writes selfstore code rather than waiting to be pointed
at a URL:

```sh
cp -r node_modules/selfstore/skills/selfstore ~/.claude/skills/

# or, to follow the repository
claude plugin marketplace add selfstoredev/selfstore
claude plugin install selfstore@selfstore
```

[`skills/selfstore/SKILL.md`](./skills/selfstore/SKILL.md) is plain Markdown
with no assistant-specific instruction in the body, so it doubles as an
`AGENTS.md` for anything else that reads one. It carries the decision (is this
the right tool at all) and the five things a first integration gets wrong, and
hands over to the reference below for the rest. `npm run skill` fails when it
names something this package no longer has.

`llms.txt` at the package root summarizes the API with canonical snippets, and
[RECIPES.md](./RECIPES.md) has copy-paste tasks. The `examples/` folder holds
the same mini-apps, type-checked. A few rules hold for every integration. Every
record needs a string `id`, which the simple store enforces and the advanced
one only logs. Always branch on `err.code`, never parse error messages. Treat
`DECRYPT_FAILED` as "wrong password or corrupted file", since the two are
indistinguishable by design. An empty password means "not encrypted".
Collection names starting with `__` are reserved.

## Stability

The number on the package is not what you are trusting - the file is.

**A backup written by any version of selfstore stays readable by every later
version.** The test suite enforces it, and it holds across majors too. The format is [specified](./SPEC.md) and readable without this library
at all, including from Python, so leaving is documented rather than promised.

The package itself follows semver, with a major reserved for a change that stops
an app compiling or alters what it already does - a new default counts. Releases
are deliberate and batched, not one per merge. The rules, and what the version
history reads like, are in [RELEASING.md](./RELEASING.md).

**The one exception is `selfstore/groups`, which is experimental.** Its
exports may change shape, or be withdrawn, in a MINOR release. Every other
entry waits for a major. No application has shipped that API yet, so no second
pair of hands has tested it, and it is the most security-sensitive surface
here. A contract nobody has exercised is a promise, not a fact. The risk stays
in the API and never reaches anyone's data. Group mode is format generation 2,
specified in [SPEC.md](./SPEC.md) section 12 with a canonical test vector, and
it keeps the guarantee above. An app that adopts it today may have to
recompile, and its users' files stay readable forever either way.

Published versions are never unpublished. A superseded one stays installable.
The tool for a release that should not be used is `npm deprecate`, and the tool
for a broken one is the next release.

## Install

```sh
npm install selfstore
```

ESM only, TypeScript types included, browser-first. `fflate` and `hash-wasm`
are loaded lazily via dynamic import, so they stay out of your critical bundle
until the first compress/encrypt.

## License

MIT (c) Florian Mousseau
