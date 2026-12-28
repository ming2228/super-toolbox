import {MySQL} from "@codemirror/lang-sql";
import {mysqlTokens, type Token} from "./mysqlScope.ts";

export type WriteRisk = {statement: number; sql: string; reason: string};

// MySQL can execute version comments. Expose their contents to the lexer without
// moving offsets in the original SQL or changing comment-like text in strings.
function executableSql(sql: string) {
	if (!sql.includes("/*!")) return sql;
	const parts: string[] = [];
	let offset = 0;
	MySQL.language.parser.parse(sql).iterate({
		enter({name, from, to}) {
			if (name !== "BlockComment" || !sql.startsWith("/*!", from)) return;
			const prefix = sql.slice(from, to).match(/^\/\*!\d*/)![0];
			parts.push(sql.slice(offset, from), " ".repeat(prefix.length), sql.slice(from + prefix.length, to - 2), "  ");
			offset = to;
		}
	});
	return parts.join("") + sql.slice(offset);
}

type Schema = {primaryKey: string[]; columns: {name: string; nullable: boolean}[]};
type LoadSchema = (database: string, table: string) => Promise<Schema | undefined>;
type Field = {name: string; qualifier?: string};
type FieldCheck = (field: Field, broadRange: boolean) => boolean | undefined;
type Truth = boolean | undefined;

function unwrap(tokens: Token[]) {
	while (tokens.length === 1 && tokens[0].children) tokens = tokens[0].children;
	return tokens;
}

function field(tokens: Token[]): Field | undefined {
	const path = unwrap(tokens);
	if (![1, 3, 5].includes(path.length) || !path.every((t, i) => i % 2 ? t.key === "." : !!t.name)) return;
	if (["null", "true", "false"].includes(path.at(-1)!.key)) return;
	return {name: path.at(-1)!.name!, qualifier: path.at(-3)?.name};
}

function numeric(tokens: Token[]) {
	const parts = unwrap(tokens);
	if (parts.length === 1 && ["true", "false"].includes(parts[0].key)) return Number(parts[0].key === "true");
	if (parts.length > 2 || (parts.length === 2 && !["-", "+"].includes(parts[0].key))) return;
	const text = parts.map(t => t.key).join("");
	if (!/^[+-]?\d+(\.\d+)?$/.test(text) || text.length > 15) return;
	return Number(text);
}

function nullTest(tokens: Token[]) {
	let parts = unwrap(tokens);
	let inverse = false;
	while (["!", "not"].includes(parts[0]?.key)) {
		inverse = !inverse;
		parts = unwrap(parts.slice(1));
	}
	let column: Field | undefined;
	if (parts.length === 2 && parts[0].key === "isnull" && parts[1].children) column = field(parts[1].children);
	else if (parts.at(-1)?.key === "null") {
		const negated = parts.at(-2)?.key === "not";
		if (parts.at(negated ? -3 : -2)?.key === "is") {
			column = field(parts.slice(0, negated ? -3 : -2));
			if (negated) inverse = !inverse;
		} else if (parts.at(-2)?.key === "<=>") column = field(parts.slice(0, -2));
	}
	return column && {column, inverse};
}

// Keep uncertain predicates unknown: TRUE AND a real filter is still a filter.
function constant(tokens: Token[], sql: string, check: FieldCheck, depth = 0): Truth {
	if (depth > 64 || !tokens.length) return undefined;
	const parts = unwrap(tokens);
	for (const or of [true, false]) {
		const operators = or ? ["or", "||"] : ["and", "&&"];
		let start = 0, unknown = false, between = false;
		const nulls = new Map<string, boolean>();
		for (let i = 0; i <= parts.length; i++) {
			const key = parts[i]?.key;
			if (key === "between") between = true;
			if (between && key === "and") { between = false; continue; }
			if (i < parts.length && !operators.includes(key)) continue;
			if (!start && i === parts.length) break;
			const branch = parts.slice(start, i);
			const test = nullTest(branch);
			if (test) {
				const id = JSON.stringify(test.column);
				if (nulls.get(id) === !test.inverse) return or;
				nulls.set(id, test.inverse);
			}
			const value = constant(branch, sql, check, depth + 1);
			if (value === or) return or;
			if (value === undefined) unknown = true;
			start = i + 1;
		}
		if (start) return unknown ? undefined : !or;
	}
	const test = nullTest(parts);
	if (test) return check(test.column, false) ? test.inverse : undefined;
	if (parts[0]?.key === "not" || parts[0]?.key === "!") {
		const value = constant(parts.slice(1), sql, check, depth + 1);
		return value === undefined ? undefined : !value;
	}
	const n = numeric(parts);
	if (n !== undefined) return n !== 0;
	const pos = parts.findIndex(t => ["=", "<=>", "<>", "!=", ">", "<", ">=", "<=", "like"].includes(t.key));
	if (pos < 1 || pos === parts.length - 1) return;
	const op = parts[pos].key;
	const left = unwrap(parts.slice(0, pos)), right = unwrap(parts.slice(pos + 1));
	const a = numeric(left), b = numeric(right);
	if (a !== undefined && b !== undefined) {
		switch (op) {
			case "=": case "<=>": return a === b;
			case "<>": case "!=": return a !== b;
			case ">": return a > b;
			case "<": return a < b;
			case ">=": return a >= b;
			case "<=": return a <= b;
		}
	}
	const column = field(left);
	if (column && op === "like" && right.length === 1 && /^['"]%+['"]$/.test(right[0].key)) return check(column, false);
	if (column && ((b === 0 && [">", ">=", "<>", "!="].includes(op)) || (b === 1 && op === ">="))) {
		return check(column, true);
	}
	const other = field(right);
	if (other && a === 0 && ["<", "<=", "!=", "<>"].includes(op)) return check(other, true);
	if (column && other && column.name.toLowerCase() === other.name.toLowerCase() && column.qualifier === other.qualifier) {
		if (op === "<=>") return true;
		if (check(column, false)) return ["=", ">=", "<=", "like"].includes(op);
	}
	if (left.length === 1 && right.length === 1 && /^['"]/.test(left[0].key) &&
		sql.slice(left[0].from, left[0].to) === sql.slice(right[0].from, right[0].to)) return ["=", "<=>", ">=", "<="].includes(op);
}

function targetOf(tokens: Token[], database?: string) {
	let i = tokens[0].key === "delete" ? tokens.findIndex(t => t.key === "from") + 1 : 1;
	while (["low_priority", "ignore"].includes(tokens[i]?.key)) i++;
	if (tokens[i + 1]?.key === ".") {
		database = tokens[i].name;
		i += 2;
	}
	const table = tokens[i]?.name;
	if (tokens[i + 1]?.key === "as") i++;
	const alias = tokens[i + 1]?.name;
	return {database, table, alias};
}

async function reason(tokens: Token[], sql: string, database: string | undefined, load?: LoadSchema) {
	let command = tokens[0].key;
	if (command === "with") {
		const main = tokens.findIndex(t => ["update", "delete", "select", "insert"].includes(t.key));
		if (main < 0) return;
		tokens = tokens.slice(main);
		command = tokens[0].key;
	}
	if (command === "truncate") return "TRUNCATE 会清空整张表，通常无法回滚。";
	if (command === "drop") {
		const object = tokens[tokens[1]?.key === "temporary" ? 2 : 1]?.key;
		if (object === "table") return "DROP TABLE 会删除表结构和表内全部数据。";
		if (object === "database" || object === "schema") return "会删除整个数据库及其中的所有表和数据。";
		return "DROP 会移除数据库对象，可能影响数据、权限或依赖它的业务。";
	}
	if (command === "alter" && tokens.some(t => t.key === "drop")) return "ALTER 包含 DROP 操作，可能删除字段、分区、索引或约束。";
	if (command !== "delete" && command !== "update") return;
	const action = command === "delete" ? "删除" : "更新";
	const where = tokens.findIndex(t => t.key === "where");
	let why = "没有 WHERE 条件";
	if (where >= 0) {
		const end = tokens.findIndex((t, i) => i > where && ["order", "limit"].includes(t.key));
		const predicate = tokens.slice(where + 1, end < 0 ? undefined : end);
		const target = targetOf(tokens, database);
		let needsSchema = false;
		const evaluate = (schema?: Schema) => {
			why = "WHERE 条件恒成立";
			return constant(predicate, sql, (column, broad) => {
				needsSchema = true;
				const matches = !column.qualifier || [target.alias, target.table].some(name =>
					name?.toLowerCase() === column.qualifier!.toLowerCase());
				const name = column.name.toLowerCase();
				const actual = matches && schema?.columns.find(c => c.name.toLowerCase() === name);
				const primary = matches && schema?.primaryKey.some(key => key.toLowerCase() === name);
				if (!primary && !actual) {
					why = "无法确认字段 " + column.name + " 的约束，条件可能匹配全部或大量数据";
					return true;
				}
				if (broad && primary) {
					why = "主键 " + column.name + " 的范围条件可能匹配大量数据";
					return true;
				}
				if (broad || (!primary && actual && actual.nullable)) return;
				why = (primary ? "主键 " : "非空字段 ") + column.name + " 不允许为空，当前条件可能无法缩小范围";
				return true;
			});
		};
		if (evaluate() !== true) return;
		if (needsSchema && load && target.database && target.table) {
			const schema = await load(target.database, target.table);
			if (schema && evaluate(schema) !== true) return;
		}
	}
	return why + (tokens.some(t => t.key === "limit") ? "，即使有 LIMIT 也请核对" + action + "范围。" : "，可能" + action + "整张表的数据。");
}

export async function mysqlWriteRisks(sql: string, database?: string, load?: LoadSchema): Promise<WriteRisk[]> {
	if (!/delete|update|truncate|drop/i.test(sql)) return [];
	const tokens = mysqlTokens(executableSql(sql), 0) ?? [];
	const risks: WriteRisk[] = [];
	const cache = new Map<string, Schema | undefined>();
	const lookup: LoadSchema = async (db, table) => {
		const key = JSON.stringify([db, table]);
		if (!cache.has(key)) {
			try { cache.set(key, await load?.(db, table)); }
			catch { cache.set(key, undefined); }
		}
		return cache.get(key);
	};
	let start = 0, statement = 0;
	for (let i = 0; i <= tokens.length; i++) {
		if (i !== tokens.length && tokens[i].key !== ";") continue;
		if (i > start) {
			statement++;
			const batch = tokens.slice(start, i);
			if (batch[0].key === "use") database = batch[1]?.name;
			const message = await reason(batch, sql, database, lookup);
			if (message) risks.push({statement, reason: message, sql: sql.slice(tokens[start].from, tokens[i - 1].to)});
		}
		start = i + 1;
	}
	return risks;
}
