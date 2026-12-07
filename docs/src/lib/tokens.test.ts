// Contrast floors of each language's accent (docs/DESIGN.md, "Languages"), on the real surfaces, resolved from
// tokens.css as the cascade does: matching rules by specificity, then source order; var() followed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { languages } from './languages.ts';

const css = readFileSync(new URL('../styles/tokens.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

interface Rule {
	conds: Record<string, string>;
	decls: Record<string, string>;
}
// ponytail: only `:root` plus [attr='value'] selectors; tokens.css has no other kind.
const rules: Rule[] = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap(([, sel, body]) => {
	sel = sel.trim();
	if (!/^:root(\[[\w-]+='[\w-]+'\])*$/.test(sel)) return [];
	const conds = Object.fromEntries([...sel.matchAll(/\[([\w-]+)='([\w-]+)'\]/g)].map(([, k, v]) => [k, v]));
	const decls = Object.fromEntries(
		body
			.split(';')
			.map((d) => d.match(/^\s*(--[\w-]+)\s*:\s*([\s\S]+?)\s*$/))
			.filter((m) => m !== null)
			.map((m) => [m[1], m[2]]),
	);
	return [{ conds, decls }];
});

type Ctx = Record<string, string>;
const matches = (r: Rule, ctx: Ctx) => Object.entries(r.conds).every(([k, v]) => ctx[k] === v);

function token(name: string, ctx: Ctx): string {
	let best: { spec: number; value: string } | undefined;
	for (const r of rules) {
		const spec = Object.keys(r.conds).length;
		// Later rules win ties, so >=.
		if (name in r.decls && matches(r, ctx) && (!best || spec >= best.spec)) best = { spec, value: r.decls[name] };
	}
	assert.ok(best, `${name} not declared for ${JSON.stringify(ctx)}`);
	const ref = best.value.match(/^var\((--[\w-]+)\)$/);
	return ref ? token(ref[1], ctx) : best.value;
}

const rgb = (hex: string) => {
	assert.match(hex, /^#[0-9a-f]{6}$/i);
	return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
};
const lum = (c: number[]) => {
	const [r, g, b] = c.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: number[], b: number[]) => {
	const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
	return (hi + 0.05) / (lo + 0.05);
};
// The sidebar's current row: 18% --signal over --chrome (fd-theme.css), mixed in sRGB.
const over = (top: number[], p: number, under: number[]) => top.map((v, i) => p * v + (1 - p) * under[i]);

const declared = [...new Set(rules.map((r) => r.conds['data-lang']).filter(Boolean))];

test('every language has a token block', () => {
	for (const { id } of languages) assert.ok(declared.includes(id), `no :root[data-lang='${id}'] block`);
});

test('a language block restates in dark every token it sets that the dark theme also sets', () => {
	const setBy = (conds: Ctx) =>
		new Set(rules.filter((r) => JSON.stringify(r.conds) === JSON.stringify(conds)).flatMap((r) => Object.keys(r.decls)));
	const dark = setBy({ 'data-theme': 'dark' });
	for (const lang of declared) {
		const own = setBy({ 'data-lang': lang });
		const ownDark = setBy({ 'data-lang': lang, 'data-theme': 'dark' });
		for (const name of own) if (dark.has(name)) assert.ok(ownDark.has(name), `${lang}: ${name} leaks into dark`);
	}
});

// undefined = no data-lang: the logo green of `/` and 404.
for (const lang of [undefined, ...declared]) {
	for (const theme of ['light', 'dark']) {
		test(`${lang ?? 'default'} ${theme}: contrast floors`, () => {
			const ctx: Ctx = { ...(lang && { 'data-lang': lang }), ...(theme === 'dark' && { 'data-theme': 'dark' }) };
			const t = (name: string) => rgb(token(name, ctx));
			const paper = t('--paper');
			const row = over(t('--signal'), 0.18, t('--chrome'));
			const floors: [string, number, number][] = [
				['--brand on --paper', ratio(t('--brand'), paper), 3],
				['--accent-text on --paper', ratio(t('--accent-text'), paper), 4.5],
				['--accent-text on the sidebar row', ratio(t('--accent-text'), row), 4.5],
				['--title on --paper', ratio(t('--title'), paper), 4.5],
				['--signal-ink on --signal', ratio(t('--signal-ink'), t('--signal')), 7.36],
				['--panel-accent on --panel', ratio(t('--panel-accent'), t('--panel')), 4.5],
				['--brand-ink on --brand', ratio(t('--brand-ink'), t('--brand')), 4.5],
			];
			for (const [what, got, floor] of floors) assert.ok(got >= floor, `${what}: ${got.toFixed(2)} < ${floor}`);
		});
	}
}

// The language switch marks each option with its own accent (--lang-<id>), whatever the page's language. Surfaces
// (fd-theme.css, "Language switch"): the button is --chrome at rest and open, the popover is a portal on :root, so
// --paper, and an option under the pointer is --chrome. Its mark is the page's own --brand.
for (const theme of ['light', 'dark']) {
	test(`${theme}: --lang-* equal each --brand and read on every real surface of the switch`, () => {
		const th: Ctx = theme === 'dark' ? { 'data-theme': 'dark' } : {};
		for (const { id } of languages) {
			const mark = token(`--lang-${id}`, th);
			assert.equal(mark, token('--brand', { ...th, 'data-lang': id }), `--lang-${id} drifted from --brand`);
			for (const page of declared) {
				const ctx = { ...th, 'data-lang': page };
				const surfaces: [string, string][] = [['popover --paper', '--paper'], ['option hover --chrome', '--chrome']];
				if (page === id) surfaces.push(['button --chrome', '--chrome']);
				for (const [what, name] of surfaces) {
					const got = ratio(rgb(mark), rgb(token(name, ctx)));
					assert.ok(got >= 3, `--lang-${id} on ${page} page, ${what}: ${got.toFixed(2)} < 3`);
				}
			}
		}
	});
}
