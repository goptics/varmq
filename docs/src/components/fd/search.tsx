import {
	SearchDialog,
	SearchDialogClose,
	SearchDialogContent,
	SearchDialogHeader,
	SearchDialogIcon,
	SearchDialogInput,
	SearchDialogList,
	SearchDialogOverlay,
	type SharedProps,
} from 'fumadocs-ui/components/dialog/search';
import { useStaticSearch } from 'fumadocs-core/search/client';

// The index is /api/search.json, written at build time (pages/api/search.json.ts). Its entries are tagged with their
// language; the provider passes the page's as `tag`.
export default function DefaultSearchDialog({ tag, ...props }: SharedProps & { tag?: string }) {
	const search = useStaticSearch({ from: '/api/search.json', tag });
	return (
		<SearchDialog {...search} {...props}>
			<SearchDialogOverlay />
			<SearchDialogContent className="shadow-none">
				<SearchDialogHeader>
					<SearchDialogIcon />
					<SearchDialogInput />
					<SearchDialogClose />
				</SearchDialogHeader>
				<SearchDialogList />
			</SearchDialogContent>
		</SearchDialog>
	);
}
