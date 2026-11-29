import { describe, it, expect, vi, afterEach } from 'vitest';
import { unshare } from './drive';
import { SelfstoreError } from '../../selfstore';
import type { DriveAuth } from './drive';

describe('unshare', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('throws TARGET_WRITE_FAILED when revoking an anyone permission fails with 500', async () => {
		const listResponse = {
			status: 200,
			ok: true,
			json: vi.fn().mockResolvedValue({
				permissions: [{ id: 'perm-1', type: 'anyone' }]
			})
		};
		const deleteResponse = {
			status: 500,
			ok: false
		};

		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValueOnce(listResponse).mockResolvedValueOnce(deleteResponse)
		);

		const auth: DriveAuth = {
			token: vi.fn().mockResolvedValue('tok'),
			reconnect: vi.fn(),
			forget: vi.fn()
		};

		const err = await unshare({ auth, fileId: 'fid' }).catch((e) => e);
		expect(err).toBeInstanceOf(SelfstoreError);
		expect(err.code).toBe('TARGET_WRITE_FAILED');
		expect(err.message).toBe('Drive revoke failed: 500');
	});
});
