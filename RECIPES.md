# Recipes

Copy-paste solutions to the things people actually do with selfstore, ordered
the way an app grows: the simple store first, then the backup-file layer, then
`selfstore/advanced` and `selfstore/groups` when your architecture asks for it.
Everything is ESM + TypeScript.

## 1. Start an app (five lines, no config)

```ts
import { selfstore } from 'selfstore';

const store = await selfstore<{ todos: Todo }>('todo-app');

await store.put('todos', { id: crypto.randomUUID(), text: 'ship it' });
store.all('todos');                       // read (typed, readonly)
store.onChange(() => render(store.all('todos'))); // local writes AND other devices
```

Auto-save to IndexedDB (debounced), save on tab hide, sync on focus and on
network return: already wired. In tests and SSR (no IndexedDB) the same call
lands on an in-memory cache, so this exact code runs under vitest.

## 2. Sync across the user's devices

Connect a destination the USER owns - the same call on every device:

```ts
import { gisDriveAuth } from 'selfstore';

const outcome = await store.connectDrive(gisDriveAuth({ clientId })); // Google Drive
// or: await store.connectFile();                          // a disk file (Chromium)
// or: await store.connectWebdav({ url, username, password }); // Nextcloud & friends

switch (outcome) {
  case 'started':   break; // destination was empty: this device now lives there
  case 'merged':    break; // it held a backup: both sides folded, nothing lost
  case 'manual':    break; // no File System Access: offer store.downloadBackup()
  case 'cancelled': break; // the user closed the picker / consent
}
```

If the destination holds an ENCRYPTED backup and you passed no password, the
call throws `PASSWORD_REQUIRED` before touching anything: prompt, then retry
with `connectDrive(auth, { password })`. A wrong password throws `DECRYPT_FAILED`,
also before touching anything: prompt again.

Google's consent is a popup, and a browser only opens it inside the activation
of a click. On a cold first click the Identity Services script is still
downloading when that window closes, the popup is blocked, and Google answers
as if the user had refused. Load it when the screen holding the Drive button
opens, not on the click:

```ts
import { preloadGoogleIdentity } from 'selfstore';

preloadGoogleIdentity(); // contacts accounts.google.com, so call it only there
```

## 3. Encrypt end to end, and hand the user a real backup

`protect()` encrypts the connected destination, so connect one first (recipe 2).
With none, or after a connect that answered `'cancelled'`, it throws
`NOT_CONNECTED`. After `'manual'` it encrypts every downloaded copy, and a reload
asks for the password (`unlock()`) before the next export. Until it is called, the destination and the downloaded
file are plain ZIPs; `connectDrive(auth, { password })` encrypts a new
destination from its first write.

```ts
await store.protect('a passphrase the user chose'); // AES-256-GCM over Argon2id
// From here every byte leaving the device is ciphertext. Reversible:
await store.unprotect();

// A portable .zip (encrypted while protected). FALSE means the user closed the
// save dialog: nothing was written, so do not record "backed up today".
const saved = await store.downloadBackup();
const blob = await store.exportBackup(); // the same file, yours to route
```

### 3b. Several passwords on one backup (key slots)

One encrypted file, more than one secret that opens it - a spouse's password,
a printed recovery code, a share key. Slots wrap the same random data key, so
adding or removing one never re-encrypts the data:

```ts
const adv = store.advanced; // or your createLocalStore instance directly

const id = await adv.addEncryptionKey('the second password'); // both open it now
adv.listEncryptionKeys();                 // [{ id: '...' }, { id: '...' }]
await adv.removeEncryptionKey(id);        // that password stops opening REWRITES

// Removing a slot is NOT revocation (whoever held the password may hold the
// file). To actually revoke, CHANGE the password - a data-key rotation:
await adv.setEncryption('a fresh password'); // every old secret stops opening
```

The store write-verifies every slot change (the new table must open before the
file lands), refuses removing the slot your own session unlocks with, and caps
the table at 8 slots.

## 4. Import a backup file the user picks

```ts
import { restore } from 'selfstore';

const file = await pickFile(); // an <input type=file> File/Blob

// Peek before importing - cleartext header, no password, no decrypt:
const meta = await restore(file).meta();
if (meta.app !== 'todo-app') warn(`This backup is from "${meta.app}".`);

// Replace this store's data with the file (removals propagate like edits).
// Add `apps: []` to accept this app's own backups only, or list other names.
await store.importBackup(file, {
  password: (await restore(file).isEncrypted()) ? await promptPassword() : undefined
});
```

### 4b. Start over after a forgotten `cacheLock` secret

A sealed cache whose secret is gone is unreadable by design, so the app has to
offer a way out: abandon it and rebuild from a backup file. **The order is the
whole recipe.** Clearing first and restoring second looks natural and is a data
loss waiting to happen: if the file turns out to be sealed with a different
password, the user has lost the cache AND kept nothing from the file.

Read the backup first. `read()` decrypts into memory and touches no storage, so
a wrong password costs a retry and nothing else.

```ts
import { restore, selfstore } from 'selfstore';
import { indexedDbCache } from 'selfstore/advanced';

// 1. Prove the file opens. Throws DECRYPT_FAILED / BAD_FORMAT - show that,
//    and let the user try another password. Nothing has been destroyed yet.
await restore(file).withPassword(password).read();

// 2. Only now abandon the unreadable cache (clear() needs no key).
await indexedDbCache('my-app', { lock: true }).clear();

// 3. Reopen under the new secret and fill it from the file.
const store = await selfstore('my-app', { cacheLock: async () => password });
await store.importBackup(file, { password });
```

Step 1 also decides the secret: reusing the backup's own password means the
user has nothing new to remember, which matters at the exact moment they have
just proved they forget passwords. Ask for a different one only when the
backup's fails your `passwordPolicy`.

## 5. The string-id rule (and remapping it)

Every record needs a non-empty **string id**: it is what the multi-device
merge keys on. The simple store enforces it at `put()` with a clear error
instead of letting a record silently never sync.

```ts
import { selfstore } from 'selfstore';

await store.put('todos', { id: crypto.randomUUID(), text: 'good' });

// Your records key on another field? One option:
const crm = await selfstore('crm', { sync: { ids: { contacts: 'uuid' } } });

// Per-collection merge behaviour rides the same option:
const app = await selfstore('my-app', {
  sync: { strategies: { accounts: 'lww-map' }, fallback: 'lww-set' }
});
// lww-set: later write per id wins. lww-map: concurrent edits to DIFFERENT
// fields both survive. grow-set: append-only union. manual: surface conflicts.
```

## 6. Render the status, handle the two gate gestures

The store is headless: it ships stable KEYS, you ship the copy.

```ts
store.subscribe(() => {
  statusBar.textContent = t(store.status.labelKey);   // e.g. 'status.saved'
  if (store.error) toast(t(store.error.labelKey));    // e.g. 'error.authExpired'
});

// `status.action` names the ONE gesture that would move things forward.
// There are four, and leaving any of them unhandled shows the user a problem
// with no way to act on it:
switch (store.status.action) {
  case 'unlock':             await store.unlock(await promptPassword()); break;
  case 'reconnect':          await store.reconnect();                    break;
  case 'download':           await store.downloadBackup();               break;  // degraded file mode
  case 'choose-destination': showConnectUi();                            break;  // nothing durable yet
}
```

Transient trouble (offline, cold start, 5xx) never raises `reconnect`: edits
stay safe locally and the next save or sync retries on its own.

`<selfstore-status>` renders the same descriptor and emits
`selfstore-status-action` carrying that action - the widget deliberately does
not decide what it means (open your settings pane? start the connect journey?),
so the host must listen. A host that forgets ships a button that does nothing.

### The first-run gate

`action === 'choose-destination'` is also the whole condition for "this app has
no durable home yet": it covers both an ephemeral store and one still on the
device-only cache. Use it rather than inspecting `targetKind` by hand - the
derivation already ranks a needs-attention destination above a missing one, so
a hand-rolled condition tends to nag a user whose real problem is elsewhere.

```ts
// Ask once, up front, instead of burying the choice in a settings screen:
// data that lives only in a browser profile dies with it.
const needsAHome = () => store.status.action === 'choose-destination';
```

Offer an honest way to defer (device-only IS a working mode, just a fragile
one) and say what is risked, rather than blocking the app behind the choice.

`<selfstore-gate>` is that whole screen, ready-made: the condition above, a
full-screen frame around `<selfstore-connect>`, and the way out (see recipe
14). Build it by hand only if you want a different shape.

Framework bindings are a few lines each (`store.subscribe` + a stable
`store.state`); see "Framework bindings" in the README for React and Svelte.

## 7. Backup files WITHOUT a store (the fluent layer)

```ts
import { backup, restore, changePassword } from 'selfstore';

// Write: staged fluent - an illegal order does not compile.
await backup({ collections: { notes }, files: [] })
  .as('my-app', '1.4.0')
  .encryptedWith(password)      // omit for a plain, browsable ZIP
  .toDisk('my-app-backup.zip'); // or .toBlob() / .toBytes()

// Read
const snap = await restore(file).withPassword(password).read();

// Add, rotate or remove the password of an existing file
const rekeyed = await changePassword(blob, { from: 'old', to: 'new' });
```

## 8. The pull-model store (your app owns the data)

When your state lives in its own reactive model (Svelte runes, Redux,
signals), invert the ownership with `selfstore/advanced`:

```ts
import { createLocalStore, indexedDbCache } from 'selfstore/advanced';

const store = createLocalStore({
  app: 'my-app',
  schemaVersion: 1,
  gather: () => myApp.toSnapshot(),      // your state -> snapshot
  apply: (snap) => myApp.load(snap),     // snapshot -> your state
  cache: indexedDbCache('my-app'),
});
await store.init();                      // hydrate from cache
myApp.onEveryChange(() => store.schedule());   // debounced auto-save
// Or say what changed, and await it: the device then holds the edit already.
await store.record({ collections: { todos: { put: [todo], remove: [oldId] } } });
window.addEventListener('pagehide', () => store.flush());
```

`store.advanced` on a simple store is this same LocalStore, so you can also
stay simple and reach down for single calls.

## 9. Destinations on the advanced store (and silent reboot)

```ts
import { gisDriveAuth } from 'selfstore';
import {
  createLocalStore, indexedDbCache, driveTarget, fileTarget, webdavTarget
} from 'selfstore/advanced';

const cache = indexedDbCache('my-app');
const drive = {
  auth: gisDriveAuth({ clientId: GOOGLE_CLIENT_ID }), kv: cache.kv, fileName: 'my-app.zip'
};

const store = createLocalStore({
  app: 'my-app', schemaVersion: 1, gather, apply, cache,
  restoreTarget: async (kind) => (kind === 'drive' ? driveTarget.fromSession(drive) : null), // silent reboot
});
await store.init();

// On a user click (opens Google consent the first time):
const target = await driveTarget.connect(drive);
if (target) await store.attachTarget(target, { strategy: 'merge', password }); // null: cancelled

// Disk file (Chromium) and WebDAV work alike, null included:
const f = await fileTarget.connect({ kv: cache.kv, fileName: 'my-app.zip' });
const w = await webdavTarget.connect({ kv: cache.kv, config: { url, username, password } });
```

## 10. Write your own destination (S3, your KV, anything)

```ts
import { AuthExpiredError, type BackupTarget } from 'selfstore/advanced';

const bucket: BackupTarget = {
  kind: 's3',                       // any string except 'device' / 'file-manual'
  label: 'my bucket',
  async save(blob) { await putObject(KEY, blob); return null; },
  async load() { return (await getObject(KEY)) ?? null; },
  async isReady() { return true; }, // false = transient (retried);
  async reconnect() { return true; }, // THROW AuthExpiredError = genuine loss
  async disconnect() {}             // forget locally; never delete remote data
};
await store.connectTarget(bucket);  // simple store
// or: await advancedStore.attachTarget(bucket, { strategy: 'merge' });
```

Complete typechecked version: `examples/custom-target.ts`.

## 11. Share a store between people with read-only links (peers)

Nobody grants write access to anything: each member publishes their own copy
and shares it READ-ONLY; everyone attaches the others' links as peers. Every
converge folds the peers in and republishes the merged state, so members
gossip through each other (a star around one member is enough).

```ts
import { webdavTarget } from 'selfstore/advanced';

// Alice's app. Her own target is where SHE publishes; Bob's copy is a peer.
const bob = webdavTarget.peer({ url: BOB_SHARE_URL, label: 'Bob' });
// Any target is also a PeerSource, and a bare public link is three lines:
//   const bob = { label: 'Bob', load: () => fetch(url).then(r => r.ok ? r.blob() : null) };

await store.attachTarget(myTarget, { password: groupPassphrase }); // my copy
store.attachPeer(bob, { id: 'bob' }); // his copy, read-only

// Phase-1 crypto: ONE group passphrase opens every member's copy (exchange it
// once over the channel that carries the links). Peer problems never block
// your own saves; render them per peer:
for (const p of store.state.peers) {
  if (p.lastError) console.warn(`${p.label}: ${p.lastError.code}`);
}

// Re-attach peers at boot (they are not persisted), like restoreTarget:
// store.attachPeer(rebuildBobSource(), { id: 'bob' });
```

Deletions propagate (tombstones): set `tombstoneHorizonMs` well above the
longest a member stays offline, or leave it unset. The full model, failure
table and operational notes live in `PEERS.md`.

### 11b. Mirrors: share WITHOUT touching anyone's own file

The variant that keeps every member's own file exactly what its owner chose
(plaintext, or their own password): nobody re-keys their backup for the
share. Each member attaches a write-only MIRROR - a published copy of their
store, re-encoded under the share key after every save or converge that
moved data - and reads the others' mirrors as peers WITH that key:

```ts
// Alice: her own file stays plaintext on HER target. The share never touches it.
store.attachMirror(myCopyTarget, { password: shareKey }); // my published copy
store.attachPeer(bobCopySource, { id: 'bob', password: shareKey }); // his

// Each member edits only their own file; reading the other's copy is what
// resynchronizes. Mirror problems land on state.mirrors, peers on
// state.peers - neither ever gates the store or holds a save hostage.
```

A keyed peer refuses a plaintext blob in its place (per-peer substitution
guard), and the mirror's envelope is minted once, so publishing costs no
KDF pass. Like peers, mirrors are not persisted: re-attach at boot.

A mirror carries everything by default. Leave out what must stay on this side,
and attach the mirror before the peers, so their edits keep your own value of an
excluded field:

```ts
store.attachMirror(myCopyTarget, {
  password: shareKey,
  exclude: { collections: ['secrets'], fields: { accounts: ['token'] } }
});
```

## 12. Passwordless group: per-member keys, no shared secret (experimental)

> `selfstore/groups` is the one subpath outside the semver promise: it may
> change shape, or be withdrawn, in a MINOR release, because no application has
> shipped it yet. The FILE is not experimental - group mode is format
> generation 2, specified with a canonical vector, and stays readable forever.
> Take this recipe if the model fits and you can absorb a recompile; take
> recipe 11 (one shared passphrase) if you cannot.

Same topology as recipe 11, but nobody types or shares a passphrase: every
copy is SIGNED by its author and sealed for each member. Membership is a
manifest signed by one admin.

```ts
import { identityVault, signManifest, newGroupId } from 'selfstore/groups';

// 1. Each member, once per device (sealed at rest under a device key):
const identity = await identityVault(cache.kv).loadOrCreate();
// Send { sig: identity.sigPub, enc: identity.encPub } to the admin
// over the channel you already trust (the one carrying the links).

// 2. The ADMIN alone builds and signs the membership manifest:
const manifest = {
  v: 1 as const, group: newGroupId(), seq: 1, admin: identity.sigPub,
  members: [
    { id: 'me', sig: identity.sigPub, enc: identity.encPub },
    { id: 'bob', sig: bobReply.sig, enc: bobReply.enc }
  ]
};
const signedManifest = await signManifest(manifest, identity.sigPriv);
// Distribute signedManifest with the invite (any channel; it is signed).

// 3. Every member attaches with { group } - no password parameter at all.
//    The STORE verifies the signed manifest against the admin key pinned
//    from the invite (TOFU): a bad signature rejects with SIGNATURE_INVALID
//    before anything changes.
await store.attachTarget(myTarget, {
  group: { identity, admin: pinnedAdminSigKey, manifest: signedManifest }
});
store.attachPeer(bobSource, { id: 'bob' });

// state.peers[].author = the VERIFIED member behind each copy.
// Membership changes (add or remove a member): the admin signs seq+1 and
// everyone applies it - the store re-verifies against the pinned key and
// the next publish re-envelopes accordingly:
await store.setGroup(nextSigned);
```

Opt-in: lock the identity itself behind a passphrase, so a copied browser
profile (or an exfiltrated IndexedDB) cannot use it. Stateless: `unlock`
returns the identity for you to hold in memory; at rest it stays sealed.

```ts
const vault = identityVault(cache.kv);
await vault.protect(passphrase); // reseal under Argon2id(passphrase)
// later, at boot:
const identity = (await vault.isProtected())
  ? await vault.unlock(passphrase) // wrong passphrase: DECRYPT_FAILED
  : await vault.loadOrCreate(); // PASSWORD_REQUIRED if locked - never re-mints
await vault.unprotect(passphrase); // opt back out: device-key mode again
```

Forgot the passphrase? There is no recovery: `vault.clear()` forgets the
identity, then re-import it from another device or ask for a fresh invite.

Honest edges: a removed member keeps what they already fetched (removal
protects the future); the invite channel is the trust root (TOFU); needs
WebCrypto Ed25519 + X25519 (evergreen browsers, Node 20+ - check
`groupCryptoAvailable()`). Details: `PEERS.md`, format: `SPEC.md` section 12.

## 13. The connect/share/join screens without re-deriving the rules (flows)

The journeys around the store - pick a destination, run the share panel, open
an invitation - are where connection UIs accumulate their bugs: double popups,
a cancel treated as an error, a wrong password half-attaching, a flaky listing
blanking the panel. `selfstore/flows` ships them as HEADLESS state machines:
you render the snapshot and call the actions, the ordering and failure rules
are already right (and pinned by tests).

```ts
import { connectFlow } from 'selfstore/flows';
import { gisDriveAuth } from 'selfstore';

const flow = connectFlow(store, {
  drive: gisDriveAuth({ clientId }),
  file: true, // degrades to manual download where the picker API is missing
  webdav: true // renders your form step, then flow.submitWebdav(config)
});

flow.subscribe(render); // Svelte: $flow just works; React: useSyncExternalStore
// in your click handler (the popup must belong to the gesture):
flow.choose('drive');
// then, driven by snapshot.step:
flow.submitPassword(typed); // 'password': proven BEFORE anything attaches
flow.resolveConflict('merge'); // 'conflict': or 'resume' / 'replace'
```

The `conflict` step only appears when you declared local data worth asking
about (`{ hasLocalData: () => store.all('todos').length > 0 }`); otherwise the
flow applies `defaultResolution` - `'merge'` unless you choose `'resume'`
(the existing backup wins; the intuitive default when connecting means
"open my backup") or `'replace'` (this device wins). An encrypted backup
still proves its password first, whatever the resolution.

If your app already holds a secret (its own passphrase, a key it derived),
hand it over with `{ password: () => myPassphrase }` and a backup this
journey creates is encrypted from its very first write - no cleartext on the
destination, not even briefly. A store built with `requireEncryption` needs
this: without a password the attach is refused outright
(`ENCRYPTION_REQUIRED`). It is never tried against a backup that is already
encrypted - that one goes through the password step as usual - so a secret
that happens to differ can neither fail the connect nor overwrite what it
cannot read.

`shareFlow(engine)` and `joinFlow(link, engine)` run the share panel and the
invitation journey over a small engine port YOU implement (how links travel -
a Drive public link, a relay - is your app's business). The machines bring the
hard-won rules: a transient listing failure keeps the last-known members
(`stale: true`) instead of blanking the panel, removals are confirmed before
they leave the snapshot, removing yourself is refused, joining previews before
it commits, and the account switch is part of the journey. The share engine's
optional moves (`removeMember`, `revokeAll` - end the whole share in one
gesture) surface as `canRemoveMembers` / `canRevokeAll` in the snapshot, so a
panel only renders what its engine can actually do. A join engine
whose own popup the user closed resolves `null` from `join()`: the flow
returns to 'ready' silently - backing out of a human gesture is never an
error in these flows.

## 14. The same screens, ready-made (widgets)

When you do not want to build the connect/share/join UI at all, the widgets
render the flows for you - and stay YOUR app visually: fonts and colors
inherit from the page, every knob is a CSS custom property, every node is
restylable through `::part()`, and every string is replaceable through
`labels` (which is also how you localize them).

```ts
import { defineSelfstoreWidgets } from 'selfstore/widgets';
defineSelfstoreWidgets(); // <selfstore-connect>, <selfstore-gate>, <selfstore-share>, ...
```

```html
<selfstore-connect id="connect"></selfstore-connect>
<style>
  selfstore-connect { --selfstore-accent: #7c3aed; --selfstore-radius: 8px; }
  selfstore-connect::part(button-primary) { text-transform: uppercase; }
</style>
<script type="module">
  import { gisDriveAuth } from 'selfstore';

  const el = document.querySelector('#connect');
  el.store = store; // the simple store (or a hand-built FlowHost)
  el.targets = { drive: gisDriveAuth({ clientId }), file: true, webdav: true };
  el.labels = { 'connect.title': 'Où garder vos données\u00A0?' }; // partial, merges over EN
  el.addEventListener('selfstore-connected', (e) => console.log(e.detail.outcome));
</script>
```

`store` is idempotent on all three store-taking widgets: assigning the same
handle again does nothing. So set it straight from a reactive effect (Svelte
`$effect`, React `useEffect`, Vue `watchEffect`) and let that effect re-run as
often as your framework likes - a journey in progress survives, and a store
created AFTER the widget was mounted still reaches it.

```ts
$effect(() => {
  el.store = app.store; // null now, a real handle later: both land
});
```

`<selfstore-gate>` is `<selfstore-connect>` wrapped in the first-run screen of
recipe 6: it opens itself while `status.action === 'choose-destination'`, shuts
as soon as the store has a home, and offers the honest way out. It takes the
connect knobs (`targets`, `options`, `icons`, `recommended`, `advanced`) and
passes them down; your own chrome goes in three slots. On the gate those knobs are
properties: a `recommended` attribute is read by `<selfstore-connect>` and
`<selfstore-storage>` only.

```html
<selfstore-gate id="gate">
  <img slot="brand" src="/logo.svg" alt="" />
  <a slot="extra" href="/?demo">See the demo instead</a>
</selfstore-gate>
<script type="module">
  const gate = document.querySelector('#gate');
  gate.targets = { file: true, webdav: true };
  gate.recommended = 'file';
  gate.store = store; // set last: the gate opens as soon as it can read the status
  gate.addEventListener('selfstore-gate-deferred', () => track('device-only'));
</script>
```

Set `armed = false` while your app is still restoring its destination, so a
connected user never glimpses the gate on the way in, and `deferrable="false"`
if your app truly cannot run device-only. `targets`, `options` and the frame
are read when the gate opens: while it is on screen it is never rebuilt, so a
connect journey in progress cannot be dropped under the user. `gate.connect`
is the child element (and `gate.connect.flow` its flow) for programmatic
control.

`<selfstore-share>` and `<selfstore-join>` take the same engine ports as
their flows (recipe 13): `shareEl.engine = myShareEngine`,
`joinEl.link = location.href; joinEl.engine = myJoinEngine`. Events:
'selfstore-link-created', 'selfstore-joined', 'selfstore-join-refused'.
Custom elements work as-is in plain HTML, Svelte, Vue and React; for
programmatic control, `el.flow` is the underlying flow.

Every knob is optional; the default is the full journey. On
`<selfstore-connect>`, the destinations render in the order your `targets`
object writes them, and `recommended="drive"` badges one card (part `tag`).
`<selfstore-share>` renders ONE link per level: a level either shows its
live link (QR, copy, revoke) or a create button for it - no second write
link next to a first, and nothing to name. `levels="read"` narrows what the
panel offers to create (links the engine lists always render),
`with-create="off"` / `with-members="off"` hide those sections,
`el.confirmAction = (a) => confirm('Revoke?')` vetoes every destructive
gesture (revoke, remove, stop), and
`el.qrProvider = async (url) => dataUrl` dresses each link with a QR image
(part `qr`) without adding a dependency. An engine that implements
`revokeAll()` (end the whole share in one move) gets a quiet "Stop sharing"
link at the panel's foot - rendered only once somebody besides you is in
the members list (alone, revoking a link already ends everything); success
emits 'selfstore-share-stopped'. On `<selfstore-join>`,
`variant="banner"` collapses the card to a one-line row for pages that render
their own preview. An empty-string label (`labels: { 'share.title': '' }`)
hides an optional heading. Every widget also takes `options` for its flow:
`connectEl.options = { defaultResolution: 'resume' }` adopts an existing
backup without asking, and `joinEl.options = { deadlineMs: 120000 }` keeps a
join whose engine opens an account chooser from timing out mid-popup.

## 15. Files, and a real CRDT document inside the store

```ts
const id = await store.putFile({ bytes, name: 'scan.pdf', mime: 'application/pdf' });
store.getFile(id);        // { id, name, mime, bytes }
store.allFiles();
await store.removeFile(id);
```

The id defaults to the **SHA-256 of the bytes**. Keep that default: files merge
by a union on their id with no clock to order two bodies, so different bytes
under the same id means one device's copy is dropped, silently. `putFile`
refuses that (identical bytes are a no-op); `{ replace: true }` is the explicit
opt-out, right only for a body written on one device.

Deletions do not propagate, so tie a file's lifetime to a record and let the
record's deletion drive the cleanup.

That same union is what lets a sequence CRDT live here, which is the answer to
"two people typing in one paragraph" that LWW cannot give. Yjs updates are
commutative and idempotent, so under content ids the union IS the merge:

```ts
const doc = new Y.Doc();
const fold = () => {
  for (const f of store.allFiles()) if (f.mime === UPDATE_MIME) Y.applyUpdate(doc, f.bytes, FOLDED);
};
fold();                                   // read path: everything we hold
store.onChange(fold);                     // and everything that arrives
doc.on('update', (u, origin) => {         // write path: one immutable update each
  if (origin !== FOLDED) void store.putFile({ bytes: u, mime: UPDATE_MIME });
});
```

Never one stable id for the document: that is exactly the case where the union
drops an edit. `examples/yjs-document.ts` is the complete version, with the
compaction pass and its honest limit.

Test/SSR tip: the simple store already falls back to memory with no IndexedDB;
on the advanced store swap `indexedDbCache('my-app')` for `memoryCache()`. See
the API surface in `llms.txt`, the container layout in `SPEC.md`, and the
security analysis in `THREAT-MODEL.md`.
