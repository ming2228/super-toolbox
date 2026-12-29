import {databaseQueryPageSize, type DatabaseSqlRange} from "../../../../shared/databaseManager.js";

export const automaticQueryLimit = databaseQueryPageSize;

export type Token = {text: string; keyword: string; start: number; end: number; depth: number};
export type MysqlTableChange = {kind: "create" | "drop"; tables: {database?: string; table: string}[]};
type Statement = DatabaseSqlRange & {sql: string; originalSql: string; command: string; transactionContinues?: boolean; start: number; summary: string; autoLimit?: number;
	manualWindow?: {prefix:string; suffix:string; offset:number; limit:number};
	tokens?: Token[];
	sqlAtOffset?: (offset: number, size?: number) => string; tableChange?: MysqlTableChange};
type BatchOptions = {limitResults?: boolean; rejectExecutableComments?: boolean; includeTokens?: boolean};
const word = /[a-zA-Z0-9_$\u0080-\uffff]/;
const queryKeywords = new Set(["SELECT", "TABLE", "VALUES"]);
const cteKeywords = new Set([...queryKeywords, "UPDATE", "INSERT", "DELETE", "REPLACE"]);

export class MysqlQuerySyntaxError extends Error {
	readonly from: number;
	readonly to: number;

	constructor(message: string, from: number, to: number) {
		super(message);
		this.from = from;
		this.to = to;
	}
}

export function mysqlIdentifier(text: string, ansiQuotes: boolean): string | undefined {
	if (/^`(?:``|[^`])+`$/.test(text)) return text.slice(1, -1).replaceAll("``", "`");
	if (ansiQuotes && /^"(?:""|[^"])+"$/.test(text)) return text.slice(1, -1).replaceAll('""', '"');
	if (/^[\w$\u0080-\uffff]+$/.test(text)) return text;
}

export class MysqlQueryBatch {
	private offset = 0;
	private delimiter = ";";

	private readonly script: string;
	private readonly options: BatchOptions;
	constructor(script: string, options: BatchOptions = {}) {
		this.script = script;
		this.options = options;
	}

	next(noBackslashEscapes = false, ansiQuotes = false): Statement | undefined {
		let start = this.offset;
		let depth = 0;
		const tokens: Token[] = [];
		while (this.offset < this.script.length) {
			const position = this.offset;
			const character = this.script[position]!;
			if (!tokens.length && character.toUpperCase() === "D" &&
				(this.script.slice(this.script.lastIndexOf("\n", position - 1) + 1, position).trim() === "")) {
				const directive = /^DELIMITER[ \t]+([^ \t\r\n]+)[ \t]*(?:\r?\n|$)/i.exec(this.script.slice(position));
				if (directive) {
					const delimiter = directive[1]!;
					if (delimiter.length > 16 || /[\\'"`]/.test(delimiter) || delimiter.startsWith("/*") ||
						delimiter.startsWith("--") || delimiter.startsWith("#")) {
						throw new MysqlQuerySyntaxError("DELIMITER 分隔符无效", position, position + "DELIMITER".length);
					}
					this.delimiter = delimiter;
					this.offset += directive[0].length;
					start = this.offset;
					continue;
				}
			}
			if (this.script.startsWith(this.delimiter, position)) {
				this.offset += this.delimiter.length;
				if (tokens.length) return prepare(this.script, start, position, tokens, this.options, ansiQuotes);
				start = this.offset;
				continue;
			}
			if (/\s/.test(character)) {
				this.offset++;
				continue;
			}
			if (character === "#" || (this.script.startsWith("--", position) && /[\s\x00-\x1f]/.test(this.script[position + 2] ?? " "))) {
				const end = this.script.indexOf("\n", position);
				this.offset = end < 0 ? this.script.length : end + 1;
				continue;
			}
			if (this.script.startsWith("/*", position)) {
				const end = this.script.indexOf("*/", position + 2);
				if (end < 0) throw new MysqlQuerySyntaxError("SQL 块注释未闭合", position, position + 2);
				this.offset = end + 2;
				const text = this.script.slice(position, this.offset);
				if (/^\/\*(?:!|M!)/i.test(text)) {
					if (this.options.rejectExecutableComments) throw new Error("MCP SQL 不支持可执行注释");
					tokens.push({text, keyword: "EXECUTABLE_COMMENT", start: position, end: this.offset, depth});
				}
				continue;
			}
			let keyword = character;
			if (character === "'" || character === '"' || character === "`") {
				const escapedString = !noBackslashEscapes && (character === "'" || (character === '"' && !ansiQuotes));
				this.offset = this.endOfQuote(position, character, escapedString);
				keyword = "";
			} else if (word.test(character)) {
				this.offset++;
				while (word.test(this.script[this.offset] ?? "") && !this.script.startsWith(this.delimiter, this.offset)) this.offset++;
				keyword = this.script.slice(position, this.offset).toUpperCase();
			} else {
				this.offset++;
			}
			if (character === ")") depth--;
			tokens.push({text: this.script.slice(position, this.offset), keyword, start: position, end: this.offset, depth});
			if (character === "(") depth++;
		}
		return tokens.length ? prepare(this.script, start, this.offset, tokens, this.options, ansiQuotes) : undefined;
	}

	private endOfQuote(start: number, quote: string, allowBackslashEscapes: boolean): number {
		let index = start + 1;
		while (index < this.script.length) {
			if (this.script[index] === quote) {
				if (this.script[index + 1] !== quote) return index + 1;
				index += 2;
			} else if (this.script[index] === "\\" && allowBackslashEscapes) {
				index += 2;
			} else index++;
		}
		throw new MysqlQuerySyntaxError("SQL 字符串或标识符未闭合", start, start + 1);
	}
}

function tableChange(tokens: Token[], ansiQuotes: boolean): MysqlTableChange | undefined {
	const command = tokens[0]?.keyword;
	const temporary = tokens[1]?.keyword === "TEMPORARY";
	if (!(command === "DROP" || (command === "CREATE" && temporary))) return;
	let index = temporary ? 2 : 1;
	if (tokens[index++]?.keyword !== "TABLE") return;
	if (tokens[index]?.keyword === "IF") index += command === "CREATE" ? 3 : 2;

	const tables: MysqlTableChange["tables"] = [];
	do {
		const first = mysqlIdentifier(tokens[index++]?.text ?? "", ansiQuotes);
		if (!first) return;
		if (tokens[index]?.text === ".") {
			index++;
			const table = mysqlIdentifier(tokens[index++]?.text ?? "", ansiQuotes);
			if (!table) return;
			tables.push({database: first, table});
		} else tables.push({table: first});
		if (command === "CREATE") break;
	} while (tokens[index++]?.text === ",");
	return {kind: command === "CREATE" ? "create" : "drop", tables};
}

function prepare(script: string, start: number, end: number, tokens: Token[], options: BatchOptions, ansiQuotes: boolean): Statement {
	const source = script.slice(start, end);
	const sql = source.trim();
	const statementStart = start + source.length - source.trimStart().length;
	const statementCommand = tokens[0]!.keyword;
	const optionIndex = tokens[1]?.keyword === "WORK" ? 2 : 1;
	const transactionContinues = (statementCommand === "ROLLBACK" && tokens[optionIndex]?.keyword === "TO")
		|| ((statementCommand === "ROLLBACK" || statementCommand === "COMMIT") && tokens[optionIndex]?.keyword === "AND" && tokens[optionIndex + 1]?.keyword === "CHAIN");
	const location = {start: statementStart, from: tokens[0]!.start, to: tokens.at(-1)!.end,
		...(options.includeTokens ? {tokens} : {}),
		originalSql: sql, command: statementCommand, ...(transactionContinues ? {transactionContinues: true} : {})};
	const prefix = sql.replace(/\s+/g, " ").slice(0, 85);
	if (options.limitResults === false) return {sql, ...location, summary: prefix};
	const allTokens = tokens.filter(({keyword}) => keyword !== "EXECUTABLE_COMMENT");
	const depthCounts = new Map<number, number>();
	for (const {depth} of allTokens) depthCounts.set(depth, (depthCounts.get(depth) ?? 0) + 1);
	let startDepth = 0;
	// A complete parenthesized query can be limited inside its surrounding parentheses.
	while (allTokens[startDepth]?.keyword === "(" && allTokens.at(-1 - startDepth)?.keyword === ")" &&
		allTokens.at(-1 - startDepth)?.depth === startDepth && depthCounts.get(startDepth) === 2) {
		startDepth++;
	}
	const content = allTokens.slice(startDepth, allTokens.length - startDepth);
	const outer = content.filter(({depth}) => depth === startDepth);
	const first = content.find((token) => token.keyword !== "(");
	let command = first?.keyword;
	if (command === "WITH") command = outer.slice(1).find((token) => cteKeywords.has(token.keyword))?.keyword;
	if (!command || !queryKeywords.has(command)) {
		const change = tableChange(tokens, ansiQuotes);
		return {sql, ...location, summary: prefix, ...(change ? {tableChange: change} : {})};
	}

	const from = outer.findIndex(({keyword}) => keyword === "FROM");
	const table = from === -1 ? undefined : outer[from + 1];
	const summary = table && (table.text[0] === '`' || /^[\w$\u0080-\uffff]+$/.test(table.text))
		? (outer[from + 2]?.keyword === "." ? outer[from + 3]?.text ?? table.text : table.text).replace(/^\x60|\x60$/g, "")
		: prefix;
	// Preserve the original statement for replay validation, counting and export.
	const limitIndex = outer.findIndex(token => token.keyword === "LIMIT");
	if (command === "SELECT" && limitIndex >= 0 && !tokens.some(t => t.keyword === "EXECUTABLE_COMMENT") &&
		!outer.some(t => t.keyword === "INTO")) {
		const args = outer.slice(limitIndex + 1).map(t => t.text.toUpperCase());
		const comma = args[1] === ",";
		if ((args.length === 1 || (args.length === 3 && (comma || args[1] === "OFFSET"))) &&
			/^\d+$/.test(args[0]!) && (args.length === 1 || /^\d+$/.test(args[2]!))) {
			const limit = Number(args[comma ? 2 : 0]);
			const offset = Number(comma ? args[0] : args[2] ?? 0);
			if (Number.isSafeInteger(limit + offset)) {
				return {sql, ...location, summary, manualWindow: {
					prefix: script.slice(start,outer[limitIndex]!.start), suffix: script.slice(outer.at(-1)!.end,end), offset, limit
				}};
			}
		}
	}
	if (outer.some(({keyword}) => keyword === "LIMIT" || keyword === "INTO") ||
		tokens.some(({keyword}) => keyword === "EXECUTABLE_COMMENT")) return {sql, ...location, summary};

	const tail = outer.find(({keyword}, index) => keyword === "PROCEDURE" ||
		(keyword === "FOR" && ["UPDATE", "SHARE"].includes(outer[index + 1]?.keyword ?? "")) ||
		(keyword === "LOCK" && outer[index + 1]?.keyword === "IN"));
	const insertAt = tail?.start ?? content.at(-1)?.end;
	if (insertAt === undefined) return {sql, ...location, summary};
	const head = script.slice(start, insertAt);
	const suffix = script.slice(insertAt, end);
	const sqlAtOffset = (offset: number, size: number = automaticQueryLimit) =>
		`${head} LIMIT ${size}${offset ? ` OFFSET ${offset}` : ""} ${suffix}`.trim();
	return {
		sql: sqlAtOffset(0), ...location, summary, autoLimit: automaticQueryLimit, sqlAtOffset: tail ? undefined : sqlAtOffset
	};
}
