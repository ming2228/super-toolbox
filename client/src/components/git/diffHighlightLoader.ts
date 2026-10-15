import hljs from "highlight.js/lib/core";
import type {SideBySideRow} from "./gitLogModel.ts";
import {
	assembleSide,
	globKeyMatchesLanguage,
	languageIdForExtension,
	languageIdFromGlobKey,
	linesFromHighlightHtml,
	pathExtension,
	type HighlightLine
} from "./diffHighlight.ts";

type LanguageModule = {default: (api: typeof hljs) => unknown};

const languageModules = import.meta.glob<LanguageModule>("../../../node_modules/highlight.js/es/languages/*.js");

const knownLanguageIds = new Set(
	Object.keys(languageModules)
		.map((file) => languageIdFromGlobKey(file))
		.filter((id): id is string => Boolean(id))
);

const loaded = new Map<string, Promise<boolean>>();

function loadLanguage(id: string): Promise<boolean> {
	const cached = loaded.get(id);
	if (cached) return cached;
	const pending = (async () => {
		const key = Object.keys(languageModules).find((file) => globKeyMatchesLanguage(file, id));
		if (!key) return false;
		try {
			const mod = await languageModules[key]();
			hljs.registerLanguage(id, mod.default as Parameters<typeof hljs.registerLanguage>[1]);
			return true;
		} catch {
			return false;
		}
	})();
	loaded.set(id, pending);
	return pending;
}

async function highlightOneSide(
	rows: SideBySideRow[],
	side: "left" | "right",
	filePath: string | null
): Promise<Array<HighlightLine | null> | null> {
	if (!filePath) return null;
	const ext = pathExtension(filePath);
	if (!ext) return null;
	const languageId = languageIdForExtension(ext, knownLanguageIds);
	if (!languageId) return null;
	const ok = await loadLanguage(languageId);
	if (!ok) return null;
	try {
		return assembleSide(rows, side, (source, lineCount) => {
			const html = hljs.highlight(source, {language: languageId, ignoreIllegals: true}).value;
			return linesFromHighlightHtml(html, lineCount);
		});
	} catch {
		return null;
	}
}

export async function highlightDiffSides(
	rows: SideBySideRow[],
	beforePath: string | null,
	afterPath: string | null
): Promise<{left: Array<HighlightLine | null> | null; right: Array<HighlightLine | null> | null}> {
	const [left, right] = await Promise.all([
		highlightOneSide(rows, "left", beforePath),
		highlightOneSide(rows, "right", afterPath)
	]);
	return {left, right};
}

export async function highlightSource(source: string, filePath: string): Promise<HighlightLine[] | null> {
	const ext = pathExtension(filePath);
	const id = ext ? languageIdForExtension(ext, knownLanguageIds) : null;
	if (!id || !await loadLanguage(id)) return null;
	try {
		return linesFromHighlightHtml(hljs.highlight(source, {language: id, ignoreIllegals: true}).value, source.split("\n").length);
	} catch {return null;}
}
