#!/usr/bin/env node
/*
 * A COVERAGE FLOOR THAT STOPS FOLLOWING THE MEASURE STOPS REFUSING.
 *
 *     npm run floors        (after npm run test:coverage)
 *
 * `vitest.config.ts` says the floors only move up, in the same commit as the
 * coverage. Nothing measured that sentence, and in six weeks the lines floor
 * fell 2.9 points behind while every pull request stayed green: the gate let
 * 180 untested lines through instead of 29.
 *
 * This reads the summary the coverage run just wrote and fails when a floor
 * trails its measure by more than MAX_GAP points. The message gives the value
 * to write, so the fix is one line in the commit that raised the coverage.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const MAX_GAP = 0.5;
const METRICS = ['statements', 'branches', 'functions', 'lines'];

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const config = readFileSync(join(root, 'vitest.config.ts'), 'utf8');
const total = JSON.parse(
	readFileSync(join(root, 'coverage', 'coverage-summary.json'), 'utf8')
).total;

const late = [];
for (const metric of METRICS) {
	const floor = Number(new RegExp(`\\b${metric}:\\s*([0-9.]+)`).exec(config)?.[1]);
	const measured = total[metric]?.pct;
	if (!Number.isFinite(floor) || !Number.isFinite(measured)) {
		console.error(`floors: no floor or no measure for ${metric}, nothing was checked`);
		process.exit(1);
	}
	if (measured - floor > MAX_GAP) {
		const next = Math.floor(measured * 10) / 10;
		late.push(`${metric}: measured ${measured}, floor ${floor}, raise it to ${next}`);
	}
}

if (late.length > 0) {
	console.error(`Coverage floors trail the measure by more than ${MAX_GAP} points:`);
	for (const line of late) console.error(`  ${line}`);
	process.exit(1);
}
console.log(`floors: each floor is within ${MAX_GAP} points of its measure`);
