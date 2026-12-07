import { test } from 'node:test';
import assert from 'node:assert/strict';
import type * as PageTree from 'fumadocs-core/page-tree';
import { findNeighbour } from 'fumadocs-core/page-tree';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { langOf, langRoot, languages } from './languages.ts';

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
