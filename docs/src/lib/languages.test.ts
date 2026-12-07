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
const one: PageTree.Root = { name: 'Docs', children: [page('/a/'), page('/b/')] };

test('langOf reads the first path segment', () => {
	assert.equal(langOf('(go)/start/x.mdx'), 'go');
	assert.equal(langOf('typescript/start/x.mdx'), 'typescript');
	assert.equal(langOf('weird/x.mdx'), 'go');
});

test('langRoot picks the language root folder', () => {
	const ts = langRoot(two, 'typescript');
	assert.ok(JSON.stringify(ts).includes('"url":"/typescript/a/"'));
	assert.ok(!JSON.stringify(ts).includes('"url":"/a/"'));
	assert.ok(!JSON.stringify(langRoot(two, 'go')).includes('/typescript/'));
});

test('neighbours stop at the language edge', () => {
	assert.equal(findNeighbour(langRoot(two, 'go'), '/b/').next, undefined);
	assert.equal(findNeighbour(langRoot(two, 'typescript'), '/typescript/a/').previous, undefined);
});

test('a tree without root folders is returned as is', () => {
	assert.equal(langRoot(one, 'go'), one);
});
