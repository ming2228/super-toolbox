import {MySQL} from "dt-sql-parser/dist/parser/mysql/index.js";
import type {DatabaseSqlDiagnostic} from "../../../../shared/databaseManager.js";
import {MysqlQueryBatch, MysqlQuerySyntaxError} from "./mysqlQueryBatch.js";

const parser = new MySQL();
const diagnosticLimit = 20;

function collectDiagnostics(script: string, noBackslashEscapes = false, ansiQuotes = false): DatabaseSqlDiagnostic[] {
	const batch = new MysqlQueryBatch(script, {limitResults: false});
	const diagnostics: DatabaseSqlDiagnostic[] = [];
	try {
		for (let statement = batch.next(noBackslashEscapes, ansiQuotes); statement; statement = batch.next(noBackslashEscapes, ansiQuotes)) {
			const {sql, start} = statement;
			const errors = parser.validate(sql);
			if (!errors.length) continue;
			const lines = sql.split("\n");
			const offsets = [0];
			for (const text of lines) offsets.push(offsets.at(-1)! + text.length + 1);
			const offset = (line: number, column: number) => {
				const text = lines[line - 1];
				return text === undefined ? sql.length : offsets[line - 1]! + Array.from(text).slice(0, Math.max(0, column - 1)).join("").length;
			};
			for (const error of errors) {
				const from = Math.min(sql.length - 1, offset(error.startLine, error.startColumn));
				const to = Math.max(from + 1, offset(error.endLine, error.endColumn));
				diagnostics.push({from: start + from, to: start + to, message: error.message});
				if (diagnostics.length === diagnosticLimit) return diagnostics;
			}
		}
	} catch (error) {
		if (!(error instanceof MysqlQuerySyntaxError)) throw error;
		diagnostics.push({from: error.from, to: error.to, message: error.message});
	}
	return diagnostics;
}

export function validateMysqlQueryEditor(script: string): DatabaseSqlDiagnostic[] {
	const diagnostics = collectDiagnostics(script);
	if (!diagnostics.length || !script.includes("\\")) return diagnostics;
	// A live query can use a different escape mode. Avoid reporting an error when the alternate mode accepts the script.
	return collectDiagnostics(script, true, script.includes('"')).length ? diagnostics : [];
}
