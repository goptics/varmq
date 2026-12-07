import { test } from 'node:test';
import assert from 'node:assert/strict';
import type * as PageTree from 'fumadocs-core/page-tree';
import { findNeighbour } from 'fumadocs-core/page-tree';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { langOf, langRoot, languages, languageTabs, llmsBody } from './languages.ts';

const page = (url: string): PageTree.Item => ({ type: 'page', name: url, url });
const root = (name: string, urls: string[]): PageTree.Folder => ({
	type: 'folder',
	name,
	root: true,
	children: [{ type: 'folder', name: 'Start', children: urls.map(page) }],
});
const two: PageTree.Root = {
	name: 'Docs',
	children: [root('Go', ['/a/', '/b/']), root('TypeScript', ['/typescript/a/', '/typescript/b/'])],
};
// getPageTree() URLs carry no trailing slash; the TypeScript root starts with its index page.
const bare: PageTree.Root = {
	name: 'Docs',
	children: [root('Go', ['/', '/a', '/b']), root('TypeScript', ['/typescript', '/typescript/a'])],
};
const urls = (n: PageTree.Root | PageTree.Folder): string[] => JSON.stringify(n).match(/(?<="url":")[^"]+/g) ?? [];
const one: PageTree.Root = { name: 'Docs', children: [page('/a/'), page('/b/')] };

test('langOf reads the first path segment', () => {
	assert.equal(langOf('(go)/start/x.mdx'), 'go');
	assert.equal(langOf('typescript/start/x.mdx'), 'typescript');
	assert.equal(langOf('weird/x.mdx'), 'go');
});

test('langRoot picks the language root folder', () => {
	assert.deepEqual(urls(langRoot(two, 'typescript')), ['/typescript/a/', '/typescript/b/']);
	assert.deepEqual(urls(langRoot(two, 'go')), ['/a/', '/b/']);
});

test('langRoot matches URLs without a trailing slash', () => {
	assert.deepEqual(urls(langRoot(bare, 'typescript')), ['/typescript', '/typescript/a']);
	assert.deepEqual(urls(langRoot(bare, 'go')), ['/', '/a', '/b']);
});

test('a language without a root folder gets an empty folder', () => {
	const goOnly: PageTree.Root = { name: 'Docs', children: [root('Go', ['/a'])] };
	assert.deepEqual(langRoot(goOnly, 'typescript').children, []);
});

test('neighbours stop at the language edge', () => {
	assert.equal(findNeighbour(langRoot(two, 'go'), '/b/').next, undefined);
	assert.equal(findNeighbour(langRoot(two, 'typescript'), '/typescript/a/').previous, undefined);
});

test('a tree without root folders is returned as is', () => {
	assert.equal(langRoot(one, 'go'), one);
});

test('languages are Go then TypeScript', () => {
	assert.deepEqual(
		languages.map((l) => l.id),
		['go', 'typescript'],
	);
});

// Every internal `](/...)` link in a TypeScript page resolves to a page of its own language or of Go.
test('TypeScript page links resolve to a page', () => {
	const docs = new URL('../content/docs/', import.meta.url).pathname;
	const files = (dir: string): string[] =>
		readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
			e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.mdx') ? [join(dir, e.name)] : [],
		);
	const tsFiles = files(join(docs, 'typescript'));
	assert.ok(tsFiles.length > 0, 'no TypeScript pages');
	for (const file of tsFiles) {
		for (const [, url] of readFileSync(file, 'utf8').matchAll(/\]\((\/[^)#\s]*)/g)) {
			const path = url.replace(/^\/|\/$/g, '');
			const base = path.startsWith('typescript/') ? '' : '(go)/';
			assert.ok(existsSync(join(docs, base + path + '.mdx')), `${file}: ${url} has no page`);
		}
	}
});

const pages = [
	{ url: '/', path: '(go)/index.mdx' },
	{ url: '/start/introduction', path: '(go)/start/introduction.mdx' },
	{ url: '/typescript', path: 'typescript/index.mdx' },
	{ url: '/typescript/start/introduction', path: 'typescript/start/introduction.mdx' },
];
const tabTree: PageTree.Root = {
	name: 'Docs',
	children: [root('Go', ['/start/introduction', '/']), root('TypeScript', ['/typescript/start/introduction', '/typescript'])],
};

test('languageTabs: first sidebar page with a slash, own URLs without one', () => {
	const [go, ts] = languageTabs(tabTree, pages);
	assert.equal(go.id, 'go');
	assert.equal(go.url, '/start/introduction/');
	assert.equal(ts.url, '/typescript/start/introduction/');
	assert.deepEqual(go.urls, ['/', '/start/introduction']);
	assert.deepEqual(ts.urls, ['/typescript', '/typescript/start/introduction']);
	assert.ok(!go.urls.some((u) => u.startsWith('/typescript')));
	for (const u of [...go.urls, ...ts.urls]) assert.ok(u === '/' || !u.endsWith('/'), u);
});

test('every language has a monochrome icon', () => {
	for (const l of languages) {
		assert.match(l.icon, /^<svg /);
		assert.ok(l.icon.includes('currentColor'), l.id);
		assert.ok(!/#[0-9a-f]{3,6}/i.test(l.icon), `${l.id}: raw hex`);
	}
});

test('llmsBody: one section per language, lines sorted, TypeScript page only under TypeScript', () => {
	const body = llmsBody([
		{ title: 'Queues', description: 'q', url: '/guides/queues', lang: 'go' },
		{ title: 'Basics', description: 'b', url: '/typescript/start/basics', lang: 'typescript' },
		{ title: 'Alpha', url: '/a', lang: 'go' },
	]);
	assert.equal(body.match(/^## Go$/gm)?.length, 1);
	assert.equal(body.match(/^## TypeScript$/gm)?.length, 1);
	const go = body.indexOf('## Go');
	const ts = body.indexOf('## TypeScript');
	assert.ok(go < ts);
	assert.ok(body.indexOf('Basics') > ts);
	assert.ok(body.indexOf('Queues') < ts && body.indexOf('Alpha') < body.indexOf('Queues'));
	assert.ok(body.includes('- [Basics](https://varmq.goptics.org/typescript/start/basics.md): b'));
	assert.ok(!body.includes('## Docs'));
});
