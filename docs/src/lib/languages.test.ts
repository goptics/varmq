import { test } from 'node:test';
import assert from 'node:assert/strict';
import type * as PageTree from 'fumadocs-core/page-tree';
import { findNeighbour } from 'fumadocs-core/page-tree';
import { langOf, langRoot } from './languages.ts';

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
