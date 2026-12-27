import type {LoadDatabaseCellText} from "./DatabaseCellPreview.tsx";
import type {Evaluated} from "./databaseScripts.ts";
import {databaseQueryPageSize, type DatabaseAutomaticQueryPage, type DatabaseCell, type DatabaseQueryRefresh, type DatabaseResultSet, type DatabaseRow} from "../../../shared/databaseManager.ts";

export function restoredResult(statement:number, requestedPage:number, data:DatabaseAutomaticQueryPage | DatabaseQueryRefresh):DatabaseResultSet {
	const item = "result" in data ? data.result : data;
	const restoredPage = "result" in data ? data.page : requestedPage;
	return {statement, part:1, restoredPage, summary:`已恢复第 ${restoredPage} 页`,
		columns:item.columns, columnTypes:item.columnTypes, rows:item.rows, truncated:item.truncated};
}

export const databaseRowNumber = (page:number, offset:number) => (page - 1) * databaseQueryPageSize + offset + 1;

export type PreviewRow = {number:number; original:DatabaseCell; converted?:DatabaseCell};

export async function resultCellsForCopy(rule:Evaluated, page:number, signal:AbortSignal, load:LoadDatabaseCellText) {
	const {values,scope} = rule.evaluation;
	const cells = previewRows(rule.source,page,rule.index,values,scope)
		.map(row => rule.mode === "filter" ? row.original : row.converted ?? null);
	const {loadScriptTexts,scriptText} = await import("./databaseScripts.ts");
	const texts = await loadScriptTexts(cells.map(cell => ({cells:[cell]})),signal,load);
	signal.throwIfAborted();
	return cells.map(cell => typeof cell === "object" && cell?.kind === "truncated" ? scriptText(cell,texts) : cell);
}

export function previewRows(rows:readonly DatabaseRow[], page:number, column:number,
	values?:ReadonlyMap<DatabaseRow,string|null>, scope?:ReadonlySet<DatabaseRow>):PreviewRow[] {
	return rows.flatMap((row,index) => {
		if (scope ? !scope.has(row) : values && !values.has(row)) return [];
		const original = row.cells[column];
		return [{number:databaseRowNumber(page,index), original, converted:values?.has(row) ? values.get(row) : original}];
	});
}
