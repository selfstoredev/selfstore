#!/usr/bin/env node
/*
 * NO TRACKED FILE IS A SYMBOLIC LINK.
 *
 *     npm run links        (git ls-files -s | node scripts/links.mjs)
 *
 * A link committed from one machine points at a folder only that machine has.
 * `.gitignore` does not stop it when the pattern targets a directory, and on
 * another clone a checkout replaces the real folder with the link. Git stores
 * a link under mode 120000, so the index answers without touching the disk.
 */

import { readFileSync } from 'node:fs';

const tracked = readFileSync(0, 'utf8');
if (tracked.trim() === '') {
	console.error('links: the index listing is empty, nothing was checked');
	process.exit(1);
}
const links = tracked
	.split('\n')
	.filter((line) => line.startsWith('120000 '))
	.map((line) => line.split('\t')[1]);

if (links.length > 0) {
	console.error(`Tracked symbolic links: ${links.join(', ')}`);
	process.exit(1);
}
console.log('links: no tracked symbolic link');
