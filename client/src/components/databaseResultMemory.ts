import type {Key} from "react";
import type {DatabaseCell, DatabaseResultSet, DatabaseRow} from "../../../shared/databaseManager.ts";
import type {Evaluated} from "./databaseScripts.ts";

type GridFilters = {signature: string; values: ReadonlyMap<Key, ReadonlySet<string>>};
export type GridMemory = {
	filters?: GridFilters;
	scripts?: {signature: string; rules: Evaluated[]};
};

export function filtersForColumns(columns: readonly {filterName?: string; mysqlType?: string}[], saved?: GridFilters): GridFilters {
	const signature = JSON.stringify(columns.map(column => [column.filterName, column.mysqlType]));
	return saved?.signature === signature ? saved : {signature, values: new Map()};
}

export function pageColumnTypes(page: Pick<DatabaseResultSet, "rows" | "columnTypes">, current?: string[], initial?: string[]) {
	// A previously visited page may now be empty and return no type metadata.
	if (!page.rows?.length && !page.columnTypes?.length) return current?.length ? current : initial;
	return page.columnTypes ?? initial;
}
export type AppliedEdits = ReadonlyMap<string, ReadonlyMap<number, DatabaseCell> | null>;
type PageSource = Pick<DatabaseResultSet, "rows" | "editIds" | "rowSource">;
export type QueryRow = DatabaseRow & {index: number};
export type ResultMemory = GridMemory & {
	snapshot?: {source: PageSource; applied: AppliedEdits; rows: QueryRow[]};
};

// Script evaluations use row objects as keys. The same result page may be
// remounted after edits to an unrelated result in the same batch.
export function savedRows(memory: ResultMemory, source: PageSource, applied: AppliedEdits) {
	const snapshot = memory.snapshot;
	if (!snapshot || snapshot.source !== source) return;
	if (snapshot.applied !== applied && source.editIds?.some(id =>
		id && snapshot.applied.get(id) !== applied.get(id))) return;
	return snapshot.rows;
}

export function resultMemories(results: readonly DatabaseResultSet[]): ResultMemory[] {
	return results.map(() => ({}));
}
