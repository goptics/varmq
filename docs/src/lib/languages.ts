import type * as PageTree from 'fumadocs-core/page-tree';

export type LangId = 'go' | 'typescript';
/** `dir` is the content folder under src/content/docs. `icon` is inline SVG, one colour (`currentColor`), own drawing. */
export interface Language {
	id: LangId;
	title: string;
	dir: string;
	icon: string;
}

const mark = (glyphs: string) =>
	`<svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.5" y="1.5" width="17" height="17" rx="2"/>${glyphs}</svg>`;

export const languages: Language[] = [
	{ id: 'go', title: 'Go', dir: '(go)', icon: mark('<path d="M9.4 8.2A3.2 3.2 0 1 0 9.7 10.6H7"/><circle cx="14" cy="10.6" r="2.3"/>') },
	{
		id: 'typescript',
		title: 'TypeScript',
		dir: 'typescript',
		icon: mark('<path d="M3.5 7.5H9.5M6.5 7.5V13.5M16 8.2C14 6.8 11.7 8 12.6 9.6C13.4 10.9 16.2 10.6 15.9 12.6C15.5 14.3 13.1 14.3 11.8 13"/>'),
	},
];

/** Language of a content path such as '(go)/start/introduction.mdx'. Unknown first segment -> 'go'. */
export function langOf(path: string): LangId {
	const dir = path.split('/')[0];
	return languages.find((l) => l.dir === dir)?.id ?? 'go';
}

const firstUrl = (nodes: PageTree.Node[]): string | undefined => {
	for (const node of nodes) {
		const url = node.type === 'page' ? node.url : node.type === 'folder' ? firstUrl(node.children) : undefined;
		if (url) return url;
	}
};

// Languages served under a '/<id>' URL prefix: all but the first, Go, which lives at '/'.
const prefixed = languages.slice(1).map((l) => l.id);
const under = (url: string | undefined, id: LangId) => url === `/${id}` || !!url?.startsWith(`/${id}/`);

/**
 * The root folder node of `lang` in a page tree; the tree itself if it has no root folders. A language with no root
 * folder gets an empty folder, never another language's pages. Tree URLs may or may not end with a slash.
 * ponytail: a root folder's language comes from its first page's URL prefix. Go is the root under no other prefix.
 */
export function langRoot(tree: PageTree.Root, lang: LangId): PageTree.Root | PageTree.Folder {
	const roots = tree.children.filter((n): n is PageTree.Folder => n.type === 'folder' && !!n.root);
	if (roots.length === 0) return tree;
	const owns = (r: PageTree.Folder) => {
		const url = firstUrl(r.children);
		return lang === 'go' ? !prefixed.some((id) => under(url, id)) : under(url, lang);
	};
	return roots.find(owns) ?? { type: 'folder', name: '', children: [] };
}

const slashed = (url: string) => (url.endsWith('/') ? url : `${url}/`);

export interface LanguageTab {
	id: LangId;
	title: string;
	/** First sidebar page of the language, with a trailing slash. */
	url: string;
	/** Every page of the language, without a trailing slash (what Fumadocs' tab matching compares). */
	urls: string[];
}

/** Plain data for the language switch: one entry per language. `pages` carry Fumadocs URLs (no trailing slash). */
export function languageTabs(tree: PageTree.Root, pages: { url: string; path: string }[]): LanguageTab[] {
	return languages.map(({ id, title }) => ({
		id,
		title,
		url: slashed(firstUrl(langRoot(tree, id).children) ?? '/'),
		urls: pages.filter((p) => langOf(p.path) === id).map((p) => (p.url.length > 1 ? p.url.replace(/\/$/, '') : p.url)),
	}));
}

const site = 'https://varmq.goptics.org';

/** The body of /llms.txt: an intro, then one section per language with its pages linked to their `.md` form, sorted. */
export function llmsBody(pages: { title: string; description?: string; url: string; lang: LangId }[]): string {
	const sections = languages.flatMap(({ id, title }) => [
		`## ${title}`,
		'',
		...pages
			.filter((p) => p.lang === id)
			.map((p) => `- [${p.title}](${site}${p.url}.md): ${p.description ?? ''}`)
			.sort(),
		'',
	]);
	return [
		'# VarMQ',
		'',
		'> A typed worker pool and job queue for Go and TypeScript. Jobs live in memory, or in Redis or SQLite so they survive a restart.',
		'',
		...sections,
	].join('\n');
}
