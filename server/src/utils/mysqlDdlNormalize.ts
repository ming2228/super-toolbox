/** Matches `DEFINER=user@host` including backtick/quote forms. */
const DEFINER_RE =
	/\sDEFINER\s*=\s*(?:`[^`]+`|'[^']+'|"[^"]+"|[^\s@]+)\s*@\s*(?:`[^`]+`|'[^']+'|"[^"]+"|[^\s]+)/gi;

export function stripDefiner(sql: string): {sql: string; changed: boolean} {
	const stripped = sql.replace(DEFINER_RE, "");
	const changed = stripped !== sql;
	return {sql: stripped, changed};
}

/**
 * Remove CONSTRAINT ... FOREIGN KEY ... from CREATE TABLE body,
 * return ALTER TABLE ... ADD CONSTRAINT statements.
 */
export function splitCreateTableAndForeignKeys(createTableSql: string): {
	createTable: string;
	foreignKeys: string[];
} {
	const tableMatch = createTableSql.match(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(`[^`]+`|[^\s(]+)/i);
	const tableName = tableMatch?.[1] ?? "`unknown`";

	const foreignKeys: string[] = [];
	// Match optional leading comma + CONSTRAINT ... FOREIGN KEY ... REFERENCES ...
	// ON DELETE/UPDATE may be multi-word: SET NULL, SET DEFAULT, NO ACTION
	const onAction = String.raw`(?:\s+ON\s+(?:DELETE|UPDATE)\s+(?:CASCADE|RESTRICT|SET\s+NULL|SET\s+DEFAULT|NO\s+ACTION))*`;
	const fkRe = new RegExp(
		String.raw`,?\s*(CONSTRAINT\s+\`[^\`]+\`\s+)?FOREIGN\s+KEY\s*\([^)]+\)\s*REFERENCES\s+\`[^\`]+\`\s*\([^)]+\)` +
			onAction,
		"gi"
	);

	const createTable = createTableSql.replace(fkRe, (full, _constraintPrefix: string | undefined) => {
		const clause = full.replace(/^,\s*/, "").trim();
		foreignKeys.push(`ALTER TABLE ${tableName} ADD ${clause}`);
		return "";
	});

	// Clean double commas / trailing commas before closing paren
	const cleaned = createTable
		.replace(/,\s*,/g, ",")
		.replace(/,\s*\)/g, ")");

	return {createTable: cleaned, foreignKeys};
}
