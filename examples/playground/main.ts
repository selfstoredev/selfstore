// The playground: the whole pitch in one screen, running the published package.
//
// Three things happen here, and none of them involves a server: the notes
// persist across reloads, the store can adopt a real file on the disk, and the
// download button hands over a genuine encrypted ZIP.

import { backup, selfstore, type ConnectOutcome } from 'selfstore';
import { defineSelfstoreWidgets } from 'selfstore/widgets';

interface Note {
	id: string; // records need a string id: it is what the multi-device merge keys on
	text: string;
	[k: string]: unknown;
}

defineSelfstoreWidgets();

const store = await selfstore<{ notes: Note }>('playground');

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const notes = $<HTMLTextAreaElement>('notes');
const note = $<HTMLElement>('note');

// The status widget renders the store's headless status: saved, saving, or
// nowhere yet. No copy to write - it ships English and French.
($('status') as HTMLElement & { store: unknown }).store = store;

// Its button only names the gesture that helps: the page runs it.
$('status').addEventListener('selfstore-status-action', (e) => {
	const { action } = (e as CustomEvent<{ action: string }>).detail;
	if (action === 'reconnect') void store.reconnect();
	else $(action === 'download' ? 'download' : 'save-to-file').click();
});

// --- read ---------------------------------------------------------------

const render = (): void => {
	const saved = store.get('notes', 'the-note');
	if (saved && saved.text !== notes.value) notes.value = saved.text;
};

// onChange fires for your writes, another tab, and another device.
store.onChange(render);
render();

// --- write --------------------------------------------------------------

let timer: ReturnType<typeof setTimeout> | undefined;
notes.addEventListener('input', () => {
	clearTimeout(timer);
	// put() already debounces the save; this only keeps the store call cheap.
	timer = setTimeout(() => {
		void store.put('notes', { id: 'the-note', text: notes.value });
	}, 150);
});

// --- a real file on the disk --------------------------------------------

const OUTCOMES: Record<ConnectOutcome, string> = {
	started: 'Connected. Every change now also writes to that file.',
	merged: 'Connected. What that file held was merged with what is here.',
	manual: 'This browser cannot hold a file handle, so saving is a download each time.',
	cancelled: 'No file was chosen: your notes stay in this browser.'
};

$('save-to-file').addEventListener('click', () => {
	void (async () => {
		try {
			note.textContent = OUTCOMES[await store.connectFile()];
		} catch (err) {
			note.textContent = 'Could not connect a file: ' + String(err);
		}
	})();
});

// --- a portable backup ---------------------------------------------------

$('download').addEventListener('click', () => {
	void (async () => {
		try {
			// Encrypts this one file. store.protect() is the other gesture: it
			// encrypts a connected destination, and throws when there is none.
			const written = await backup({ collections: { notes: [...store.all('notes')] }, files: [] })
				.as('playground')
				.encryptedWith('playground-password')
				.toDisk();
			// The status then says a copy exists, instead of asking for one.
			if (written) store.advanced.markDownloaded();
			// False means the save dialog was dismissed: nothing was written, so
			// saying "backed up" would be a lie.
			note.textContent = written
				? 'Saved. It is a real ZIP, encrypted with "playground-password".'
				: 'Nothing was written - the dialog was closed.';
		} catch (err) {
			note.textContent = 'Could not write the backup: ' + String(err);
		}
	})();
});
