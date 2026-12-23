import { describe, expect, it, vi } from 'vitest';
import { memoryCache } from '../persistence/cache';
import { connectFlow } from '../flows/connect';
import { inspect } from '../selfstore';
import { restore } from '../selfstore/fluent';
import { selfstore } from './simple';

// Node has no file picker, like the browsers this mode exists for.
const PW = 'correct horse battery staple';
const open = (cache = memoryCache(), options = {}) =>
	selfstore('manual', { cache, autoSync: false, multiTab: false, ...options });
const note = { id: 'a', text: 'private' };

describe('a file the browser can only download', () => {
	it('is encrypted with the password it was connected with', async () => {
		const store = await open();
		await store.put('notes', note);
		expect(await store.connectFile({ password: PW })).toBe('manual');
		const blob = await store.exportBackup();
		expect((await inspect(blob)).encryption).not.toBe('none');
		const { collections } = await restore(blob).withPassword(PW).read();
		expect(collections.notes).toEqual([note]);
	});

	it('asks for the password again after a reload, and refuses a wrong one', async () => {
		const cache = memoryCache();
		const first = await open(cache);
		await first.put('notes', note);
		await first.connectFile({ password: PW });
		await first.dispose();

		const store = await open(cache);
		expect(store.all('notes')).toEqual([note]);
		expect(store.status.action).toBe('unlock');
		await expect(store.exportBackup()).rejects.toMatchObject({ code: 'PASSWORD_REQUIRED' });
		await store.put('notes', { id: 'b', text: 'typed while locked' });
		expect(await store.unlock('something else')).toBe(false);
		expect(store.error?.code).toBe('DECRYPT_FAILED');
		expect(await store.unlock(PW)).toBe(true);
		expect(store.error).toBeNull();
		const { collections } = await restore(await store.exportBackup())
			.withPassword(PW)
			.read();
		expect(collections.notes).toHaveLength(2);
	});

	it('serves a store that requires encryption', async () => {
		const store = await open(undefined, { requireEncryption: true });
		await store.connectFile({ password: PW });
		expect((await inspect(await store.exportBackup())).encryption).not.toBe('none');
		await expect(store.unprotect()).rejects.toMatchObject({ code: 'ENCRYPTION_REQUIRED' });
	});

	it('holds the password to the policy before anything changes', async () => {
		const store = await open(undefined, { passwordPolicy: { minLength: 12 } });
		await expect(store.connectFile({ password: 'short' })).rejects.toMatchObject({
			code: 'WEAK_PASSWORD'
		});
		expect(store.state.targetKind).toBe('device');
	});

	it('can be protected, changed and unprotected once connected', async () => {
		const store = await open();
		await store.connectFile();
		await store.protect(PW);
		await expect(
			restore(await store.exportBackup())
				.withPassword(PW)
				.read()
		).resolves.toBeTruthy();
		await store.protect('another long password');
		await expect(
			restore(await store.exportBackup())
				.withPassword(PW)
				.read()
		).rejects.toMatchObject({ code: 'DECRYPT_FAILED' });
		await store.unprotect();
		expect((await inspect(await store.exportBackup())).encryption).toBe('none');
	});

	it('keeps its password when connected again without one', async () => {
		const store = await open();
		await store.connectFile({ password: PW });
		await store.connectFile();
		expect((await inspect(await store.exportBackup())).encryption).not.toBe('none');
	});

	it('gets the password the host gave the connect journey', async () => {
		const store = await open();
		const flow = connectFlow(store.flowHost, { file: true }, { password: () => PW });
		flow.choose('file');
		await vi.waitFor(() => expect(flow.snapshot.step).toBe('connected'));
		expect((await inspect(await store.exportBackup())).encryption).not.toBe('none');
	});

	it('does not wait for the answer to the storage question of the browser', async () => {
		const cache = memoryCache();
		cache.requestPersistent = () => new Promise(() => undefined);
		const store = await open(cache);
		expect(await store.connectFile()).toBe('manual');
	});

	it('never says saved while no file holds the data', async () => {
		const cache = memoryCache();
		const first = await open(cache);
		await first.put('notes', note);
		await first.flush();
		await first.connectFile();
		expect(first.status.state).toBe('pending-download');
		await first.dispose();
		const store = await open(cache);
		expect(store.status.state).toBe('pending-download');
		store.advanced.markDownloaded();
		expect(store.status.state).toBe('saved');
	});
});
