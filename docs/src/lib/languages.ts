import type * as PageTree from 'fumadocs-core/page-tree';

export type LangId = 'go' | 'typescript';
/** `dir` is the content folder under src/content/docs. */
export interface Language {
	id: LangId;
	title: string;
	dir: string;
}

// ponytail: Go only until the TypeScript docs land.
export const languages: Language[] = [{ id: 'go', title: 'Go', dir: '(go)' }];

/** Language of a content path such as '(go)/start/introduction.mdx'. Unknown first segment -> 'go'. */
export function langOf(path: string): LangId {
	const dir = path.split('/')[0];
	return (dir === 'typescript' ? 'typescript' : 'go') satisfies LangId;
}

const firstUrl = (nodes: PageTree.Node[]): string | undefined => {
	for (const node of nodes) {
		const url = node.type === 'page' ? node.url : node.type === 'folder' ? firstUrl(node.children) : undefined;
		if (url) return url;
	}
};

/** The root folder node of `lang` in a page tree; the tree itself if it has no root folders. */
export function langRoot(tree: PageTree.Root, lang: LangId): PageTree.Root | PageTree.Folder {
	const roots = tree.children.filter((n): n is PageTree.Folder => n.type === 'folder' && !!n.root);
	if (roots.length === 0) return tree;
	// ponytail: Go pages live at '/', so they match by folder name; other languages by '/<id>/' URL prefix.
	const byUrl = roots.find((r) => firstUrl(r.children)?.startsWith(`/${lang}/`));
	const title = languages.find((l) => l.id === lang)?.title;
	return byUrl ?? roots.find((r) => r.name === title) ?? tree;
}
