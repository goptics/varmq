import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// The Go pages moved under `(go)/`, a root folder Fumadocs leaves out of the URL. go-urls.json pins every URL that
// existed before the move, so a renamed or dropped Go page fails here.
const goUrls: string[] = JSON.parse(readFileSync(new URL('./go-urls.json', import.meta.url), 'utf8'));
const docs = new URL('../content/docs/', import.meta.url).pathname;

const slugsUnder = (dir: string): string[] =>
	readdirSync(join(docs, dir), { recursive: true, encoding: 'utf8' })
		.filter((f) => f.endsWith('.mdx'))
		.map((f) => f.slice(0, -'.mdx'.length))
		.sort();

test('no Go URL moves', () => {
	assert.deepEqual(slugsUnder('(go)'), goUrls);
});
