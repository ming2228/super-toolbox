import type {Line} from "../../http/projectRunner";

export type LogPage = {
	lines: Line[];
	generation: string;
	latest: number;
	hasOlder: boolean;
	hasNewer: boolean;
};

export type Direction = "older" | "newer" | "tail";

export const maxRows = 3000;

// The server can skip sequences when searching. Only advance past the last
// match if we have scanned through the tail of this generation.
export function pageBounds(page: LogPage | undefined, direction: Direction) {
	if (!page || direction === "tail") return {};
	if (direction === "older") return {before: page.lines[0]?.seq};
	return {after: page.hasNewer ? page.lines.at(-1)?.seq : page.latest};
}

export function mergeLogPage(previous: LogPage | undefined, incoming: LogPage, direction: Direction): LogPage {
	const rows = incoming.lines;
	const older = incoming.hasOlder;
	const base = {generation: incoming.generation, latest: incoming.latest};
	if (!previous || previous.generation !== incoming.generation || direction === "tail") {
		return {...base, lines: rows, hasOlder: older, hasNewer: incoming.hasNewer};
	}
	if (direction === "older") {
		const all = rows.concat(previous.lines);
		return {...base, lines: all.slice(0, maxRows), hasOlder: older,
			hasNewer: previous.hasNewer || all.length > maxRows || previous.latest < incoming.latest};
	}
	const all = previous.lines.concat(rows);
	return {...base, lines: rows.length ? all.slice(-maxRows) : previous.lines,
		hasOlder: previous.hasOlder || all.length > maxRows, hasNewer: incoming.hasNewer};
}
