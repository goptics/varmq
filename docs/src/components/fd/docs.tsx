import { type SerializedPageTree, useFumadocsLoader } from 'fumadocs-core/source/client';
import type { TOCItemType } from 'fumadocs-core/toc';
import { DocsLayout } from 'fumadocs-ui/layouts/docs';
import type { LayoutTab } from 'fumadocs-ui/layouts/shared';
import { DocsPage } from 'fumadocs-ui/layouts/docs/page';
import { Provider, type ProviderProps } from './provider';
import { baseOptions } from './layout';
import { languages, type LanguageTab } from '../../lib/languages';

export interface DocsProps extends ProviderProps {
	tree: SerializedPageTree;
	toc: TOCItemType[];
	tabs: LanguageTab[];
}

// Each option is an explicit tab, not one derived from the tree: Fumadocs cannot match this site's tree URLs (they end
// with a slash), but it does match `urls`, a set without the slash. `data-lang` scopes the option's mark to its own accent.
function layoutTabs(tabs: LanguageTab[]): LayoutTab[] {
	return tabs.map((t) => ({
		url: t.url,
		urls: new Set(t.urls),
		title: t.title,
		icon: <span className="lang-mark" dangerouslySetInnerHTML={{ __html: languages.find((l) => l.id === t.id)!.icon }} />,
		props: { 'data-lang': t.id } as LayoutTab['props'],
	}));
}

/**
 * The React island of a docs page: the sidebar, the table of contents and the search. Astro renders the page itself
 * (pages/[...slug].astro), with its title, previous and next links and footer, so it reaches the island as static HTML
 * (a slot) that React never re-renders.
 */
export function Docs({ tree, toc, tabs, children, ...props }: DocsProps) {
	const data = useFumadocsLoader({ tree });
	return (
		<Provider {...props}>
			<DocsLayout {...baseOptions()} tree={data.tree} tabs={tabs.length > 1 ? layoutTabs(tabs) : false}>
				<DocsPage toc={toc} footer={{ enabled: false }} breadcrumb={{ enabled: false }}>
					{children}
				</DocsPage>
			</DocsLayout>
		</Provider>
	);
}
