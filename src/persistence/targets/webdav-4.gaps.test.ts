import { describe, it, expect } from 'vitest';
import { peer } from './webdav';

describe('WebDAV label fallback', () => {
	it('uses "WebDAV" when the URL cannot be parsed and no label is supplied', () => {
		const source = peer({ url: 'not a valid url' });
		expect(source.label).toBe('WebDAV');
	});

	it('prefers an explicit label over the fallback', () => {
		const source = peer({ url: 'not a valid url', label: 'MyLabel' });
		expect(source.label).toBe('MyLabel');
	});
});
