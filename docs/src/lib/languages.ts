import type * as PageTree from 'fumadocs-core/page-tree';

export type LangId = 'go' | 'typescript';
/** `dir` is the content folder under src/content/docs. */
export interface Language {
	id: LangId;
	title: string;
	dir: string;
}

export const languages: Language[] = [
	{ id: 'go', title: 'Go', dir: '(go)' },
	{ id: 'typescript', title: 'TypeScript', dir: 'typescript' },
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
