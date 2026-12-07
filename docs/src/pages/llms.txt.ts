// /llms.txt: the docs pages as a Markdown list per language, each linked to its `.md` form, for tools that read docs as text.
import type { APIRoute } from 'astro';
import { source } from '../lib/source';
import { langOf, llmsBody } from '../lib/languages';

export const GET: APIRoute = () => {
	const pages = source.getPages().map((p) => ({ title: p.data.title, description: p.data.description, url: p.url, lang: langOf(p.path) }));
	return new Response(llmsBody(pages), { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
};
