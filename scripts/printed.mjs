/*
 * WHAT THE DOCS PRINT EXISTS.
 *
 * A reader copies a block and runs it. Each check below stands for a defect
 * that shipped: an import from the wrong subpath, a call never imported, a
 * status key the store never emits, an attribute its widget ignores, an entry
 * point the reference forgot. `scripts/skill.mjs` runs it, so the gate does.
 *
 * The exports are read from the sources tsup builds, types included: the gate
 * runs before any build. It does not check arguments or behaviour.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const DOCS = ['README.md', 'RECIPES.md', 'PEERS.md', 'llms.txt', 'skills/selfstore/SKILL.md'];
const PLAYGROUND = ['examples/playground/index.html', 'examples/playground/README.md'];

/* `status.action` in backticks is the field, not a label key. */
const STATUS_FIELDS = new Set(['state', 'severity', 'action', 'actionable', 'labelKey']);
const HTML_ATTRIBUTES = new Set(['id', 'class', 'slot', 'lang', 'style']);

/** Every public name per specifier: `{ all, callable }`. */
function readEntries(root, pkg) {
	const files = Object.entries(pkg.exports)
		.filter(([, target]) => typeof target === 'object')
		.map(([subpath]) =>
			subpath === '.'
				? [pkg.name, join(root, 'src/index.ts')]
				: [`${pkg.name}/${subpath.slice(2)}`, join(root, `src/entries/${subpath.slice(2)}.ts`)]
		);
	const program = ts.createProgram(
		files.map(([, file]) => file),
		{ module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, noLib: true }
	);
	const checker = program.getTypeChecker();
	return new Map(
		files.map(([specifier, file]) => {
			const symbols = checker.getExportsOfModule(
				checker.getSymbolAtLocation(program.getSourceFile(file))
			);
			const resolved = symbols.map((s) =>
				s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s
			);
			return [
				specifier,
				{
					all: new Set(symbols.map((s) => s.name)),
					callable: symbols
						.filter((_, i) => resolved[i].flags & ts.SymbolFlags.Value)
						.map((s) => s.name)
				}
			];
		})
	);
}

/** The printed code, in reading order: fences, or the indented lines of llms.txt. */
function codeOf(name, text) {
	if (!name.endsWith('.txt')) {
		return [...text.matchAll(/```(?:ts|js|html)\n([\s\S]*?)```/g)].map((m) => ({
			code: m[1],
			line: text.slice(0, m.index).split('\n').length + 1
		}));
	}
	return text
		.split('\n')
		.map((code, i) => ({ code, line: i + 1 }))
		.filter(({ code }) => code.startsWith('    '));
}

const namesIn = (clause) =>
	clause
		.split(',')
		.map((part) => part.trim().replace(/^type\s+/, ''))
		.filter(Boolean)
		.map((part) => part.split(/\s+as\s+/)[0]);

function wrongImports(text, entries) {
	const problems = [];
	for (const [, clause, specifier] of text.matchAll(
		/import (?:type )?\{([^}]*)\} from '(selfstore(?:\/[\w-]+)?)'/g
	)) {
		const known = entries.get(specifier)?.all;
		for (const name of namesIn(clause)) {
			if (!known?.has(name))
				problems.push(`imports ${name} from '${specifier}', not exported there`);
		}
	}
	return problems;
}

/* A block may lean on the ones above it, so an import counts from there on. */
function missingImports(blocks, entries) {
	const callable = new Set([...entries.values()].flatMap((entry) => entry.callable));
	const known = new Set();
	const problems = [];
	for (const { code, line } of blocks) {
		for (const [, clause] of code.matchAll(/import (?:type )?\{([^}]*)\} from/g)) {
			namesIn(clause).forEach((name) => known.add(name));
		}
		const bare = code.replace(/\/\/.*$/gm, '');
		for (const [, name] of bare.matchAll(/(?<![.\w$'`])([A-Za-z_$][\w$]*)(?=\(|\.\w+\()/g)) {
			if (callable.has(name) && !known.has(name)) {
				known.add(name);
				problems.push(`line ${line}: the block uses ${name}, never imported`);
			}
		}
	}
	return problems;
}

function unknownStatusKeys(text, statusSource) {
	return [...text.matchAll(/['`]status\.(\w+)['`]/g)]
		.map((m) => m[1])
		.filter((key) => !STATUS_FIELDS.has(key) && !statusSource.includes(`'status.${key}'`))
		.map((key) => `names the label key status.${key}, which the store never emits`);
}

function ignoredAttributes(text, read) {
	const problems = [];
	for (const [, widget, attributes] of text.matchAll(
		/<selfstore-([a-z]+)((?:\s+[\w-]+="[^"]*")+)/g
	)) {
		const source = read(`src/widgets/${widget}.ts`);
		for (const [, name] of attributes.matchAll(/([\w-]+)="/g)) {
			if (!HTML_ATTRIBUTES.has(name) && !source.includes(`'${name}'`)) {
				problems.push(`sets ${name}="..." on <selfstore-${widget}>, which reads no such attribute`);
			}
		}
	}
	return problems;
}

/* Every connect() resolves null when the user backs out. */
const unguardedConnects = (text) =>
	/attachTarget\(\s*await /.test(text)
		? ['attaches the result of an awaited connect with no check for null']
		: [];

/** Everything the printed docs say that the library does not do. */
export function printedProblems(root, pkg) {
	const read = (path) => readFileSync(join(root, path), 'utf8');
	const entries = readEntries(root, pkg);
	const statusSource = read('src/persistence/status.ts');
	const examples = ts.sys
		.readDirectory(join(root, 'examples'), ['.ts'], ['**/node_modules'])
		.map((path) => path.slice(root.length + 1));

	const problems = [...DOCS, ...PLAYGROUND, ...examples].flatMap((name) => {
		const text = read(name);
		return [
			...wrongImports(text, entries),
			...(name.endsWith('.ts') ? [] : missingImports(codeOf(name, text), entries)),
			...unknownStatusKeys(text, statusSource),
			...ignoredAttributes(text, read),
			...unguardedConnects(text)
		].map((problem) => `${name}: ${problem}`);
	});

	const reference = read('llms.txt');
	for (const specifier of entries.keys()) {
		if (!reference.includes(`'${specifier}'`))
			problems.push(`llms.txt: never names '${specifier}'`);
	}
	return problems;
}
