import type {Language} from "./scriptEngine.ts";

export type Script = {language: Language; code: string};

export function sameScript(a: Script, b: Script) {
	return a.language === b.language && a.code === b.code;
}

export function toggleFavorite(favorites: Script[], target: Script): Script[] {
	const remaining = favorites.filter(item => !sameScript(item, target));
	return remaining.length === favorites.length ? [target, ...favorites] : remaining;
}
