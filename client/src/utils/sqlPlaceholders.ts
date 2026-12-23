import {userStorage} from "./userStorage.ts";
export type SqlPlaceholderDialect = "mysql" | "pgsql" | "sqlite";

export type SqlPlaceholder = {
	raw: string;
	name: string;
	jdbcType: string | null;
	remark: string | null;
	from: number;
};

export type SqlParamDef = {
	name: string;
	jdbcType: string | null;
	remark: string | null;
};

const STRING_TYPES = new Set([
	"VARCHAR",
	"CHAR",
	"LONGVARCHAR",
	"NVARCHAR",
	"NCHAR",
	"CLOB",
	"NCLOB",
	"TEXT",
	"TINYTEXT",
	"MEDIUMTEXT",
	"LONGTEXT",
	"JSON"
]);
const NUMBER_TYPES = new Set([
	"INTEGER",
	"INT",
	"BIGINT",
	"SMALLINT",
	"TINYINT",
	"DECIMAL",
	"NUMERIC",
	"FLOAT",
	"DOUBLE",
	"REAL",
	"NUMBER",
	"LONG"
]);
const BOOL_TYPES = new Set(["BOOLEAN", "BOOL", "BIT"]);
const DATE_TYPES = new Set(["DATE", "TIME", "TIMESTAMP", "DATETIME"]);

const NAME_RE = /^[A-Za-z_][\w.]*$/;
const NUMBER_RE = /^-?\d+(\.\d+)?$/;

export const JDBC_TYPES = [
	...STRING_TYPES,
	...NUMBER_TYPES,
	...BOOL_TYPES,
	...DATE_TYPES,
	"NULL"
].sort();

const JDBC_TYPE_SET = new Set(JDBC_TYPES);

export function isKnownJdbcType(type: string): boolean {
	return JDBC_TYPE_SET.has(type.trim().toUpperCase());
}

export function jdbcTypeKind(jdbcType: string | null): "string" | "number" | "boolean" | "date" | "null" | "auto" {
	if (!jdbcType) return "auto";
	const t = jdbcType.toUpperCase();
	if (t === "NULL") return "null";
	if (STRING_TYPES.has(t)) return "string";
	if (NUMBER_TYPES.has(t)) return "number";
	if (BOOL_TYPES.has(t)) return "boolean";
	if (DATE_TYPES.has(t)) return "date";
	return "string";
}

function skipQuoted(sql: string, i: number, quote: string): number {
	const close = quote === "[" ? "]" : quote;
	i++;
	while (i < sql.length) {
		if (quote !== "`" && quote !== "[" && sql[i] === quote && sql[i + 1] === quote) {
			i += 2;
			continue;
		}
		if (sql[i] === "\\" && quote === "'") {
			i += 2;
			continue;
		}
		if (sql[i] === close) return i + 1;
		i++;
	}
	return sql.length;
}

function skipTrivia(sql: string, i: number): number {
	while (i < sql.length) {
		if (sql.startsWith("--", i)) {
			const nl = sql.indexOf("\n", i);
			return nl < 0 ? sql.length : nl + 1;
		}
		if (sql.startsWith("/*", i)) {
			const end = sql.indexOf("*/", i + 2);
			return end < 0 ? sql.length : end + 2;
		}
		const ch = sql[i];
		if (ch === "#" && sql[i + 1] !== "{") {
			const nl = sql.indexOf("\n", i);
			return nl < 0 ? sql.length : nl + 1;
		}
		if (ch === "'" || ch === '"' || ch === "`") return skipQuoted(sql, i, ch);
		if (ch === "[") return skipQuoted(sql, i, "[");
		return i;
	}
	return i;
}

function parseInner(inner: string): {
	name: string;
	jdbcType: string | null;
	jdbcTypeSpecified: boolean;
	remark: string | null;
} | null {
	const parts = inner.split(",").map((p) => p.trim()).filter(Boolean);
	if (parts.length === 0) return null;
	const name = parts[0];
	if (!NAME_RE.test(name)) return null;
	let jdbcType: string | null = null;
	let jdbcTypeSpecified = false;
	const remarks: string[] = [];
	for (const part of parts.slice(1)) {
		const eq = part.indexOf("=");
		if (eq < 0) {
			if (part.toLowerCase() === "jdbctype") {
				jdbcTypeSpecified = true;
			} else {
				remarks.push(part);
			}
			continue;
		}
		const key = part.slice(0, eq).trim().toLowerCase();
		const value = part.slice(eq + 1).trim();
		if (key === "jdbctype") {
			jdbcTypeSpecified = true;
			if (value) jdbcType = value.toUpperCase();
		}
	}
	return {name, jdbcType, jdbcTypeSpecified, remark: remarks.length ? remarks.join("，") : null};
}

function lineAt(sql: string, index: number): number {
	let line = 1;
	for (let i = 0; i < index && i < sql.length; i++) {
		if (sql[i] === "\n") line++;
	}
	return line;
}

export type PlaceholderDiagnostic = {message: string; line: number | null};

/** 检查占位符语法与 jdbcType 是否合法，供校验/复制前使用。 */
export function validatePlaceholders(sql: string): PlaceholderDiagnostic[] {
	const diagnostics: PlaceholderDiagnostic[] = [];
	let i = 0;
	while (i < sql.length) {
		const next = skipTrivia(sql, i);
		if (next !== i) {
			i = next;
			continue;
		}
		if (sql[i] === "#" && sql[i + 1] === "{") {
			const line = lineAt(sql, i);
			const end = sql.indexOf("}", i + 2);
			if (end < 0) {
				diagnostics.push({message: "占位符未闭合，缺少 }", line});
				break;
			}
			const inner = sql.slice(i + 2, end);
			const parsed = parseInner(inner);
			if (!parsed) {
				diagnostics.push({message: `占位符 #{${inner}} 格式不正确`, line});
			} else if (parsed.jdbcTypeSpecified && !parsed.jdbcType) {
				diagnostics.push({message: `占位符 #{${parsed.name}} 的 jdbcType 缺少类型`, line});
			} else if (parsed.jdbcType && !isKnownJdbcType(parsed.jdbcType)) {
				diagnostics.push({
					message: `占位符 #{${parsed.name}} 的 jdbcType=${parsed.jdbcType} 不合法`,
					line
				});
			}
			i = end + 1;
			continue;
		}
		i++;
	}
	return diagnostics;
}

export function validateParamValue(raw: string, jdbcType: string | null): string | null {
	const value = raw.trim();
	if (!value || value.toUpperCase() === "NULL") return null;
	if (jdbcType && !isKnownJdbcType(jdbcType)) return `jdbcType=${jdbcType} 不合法`;
	const kind = jdbcTypeKind(jdbcType);
	if (kind === "number" && !NUMBER_RE.test(value)) return "请输入数字";
	if (kind === "boolean") {
		const v = value.toLowerCase();
		if (!["true", "false", "1", "0", "yes", "no"].includes(v)) return "请输入 true / false / 1 / 0";
	}
	return null;
}

export function parsePlaceholders(sql: string): SqlPlaceholder[] {
	const found: SqlPlaceholder[] = [];
	let i = 0;
	while (i < sql.length) {
		const next = skipTrivia(sql, i);
		if (next !== i) {
			i = next;
			continue;
		}
		if (sql[i] === "#" && sql[i + 1] === "{") {
			const end = sql.indexOf("}", i + 2);
			if (end < 0) break;
			const parsed = parseInner(sql.slice(i + 2, end));
			if (parsed) {
				found.push({
					raw: sql.slice(i, end + 1),
					name: parsed.name,
					jdbcType: parsed.jdbcType,
					remark: parsed.remark,
					from: i
				});
			}
			i = end + 1;
			continue;
		}
		i++;
	}
	return found;
}

export function uniqueParams(sql: string): SqlParamDef[] {
	const order: string[] = [];
	const types = new Map<string, string | null>();
	const remarks = new Map<string, string | null>();
	for (const p of parsePlaceholders(sql)) {
		if (!types.has(p.name)) {
			order.push(p.name);
			types.set(p.name, p.jdbcType);
			remarks.set(p.name, p.remark);
		} else {
			if (!types.get(p.name) && p.jdbcType) types.set(p.name, p.jdbcType);
			if (!remarks.get(p.name) && p.remark) remarks.set(p.name, p.remark);
		}
	}
	return order.map((name) => ({
		name,
		jdbcType: types.get(name) ?? null,
		remark: remarks.get(name) ?? null
	}));
}

/** 光标处于未闭合的 `#{...jdbcType=xxx` 时，返回正在输入的类型前缀。 */
export function matchJdbcTypeCompletion(textBeforeCursor: string): {prefix: string} | null {
	const open = textBeforeCursor.lastIndexOf("#{");
	if (open < 0) return null;
	const inner = textBeforeCursor.slice(open + 2);
	if (inner.includes("}")) return null;
	const m = /(?:^|,)\s*jdbcType\s*=\s*([A-Za-z_]*)$/i.exec(inner);
	if (!m) return null;
	return {prefix: m[1]};
}

/** 参数名后的第一个逗号处，返回正在输入的属性名前缀（用于提示 jdbcType）。 */
export function matchPlaceholderAttrCompletion(textBeforeCursor: string): {prefix: string} | null {
	const open = textBeforeCursor.lastIndexOf("#{");
	if (open < 0) return null;
	const inner = textBeforeCursor.slice(open + 2);
	if (inner.includes("}")) return null;
	const firstComma = inner.indexOf(",");
	if (firstComma < 0 || firstComma !== inner.lastIndexOf(",")) return null;
	const name = inner.slice(0, firstComma).trim();
	if (!NAME_RE.test(name)) return null;
	const after = inner.slice(firstComma + 1);
	if (after.includes("=")) return null;
	const m = /^\s*([A-Za-z_]*)$/.exec(after);
	if (!m) return null;
	return {prefix: m[1]};
}

function quoteString(value: string, dialect: SqlPlaceholderDialect): string {
	if (dialect === "mysql") return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
	return `'${value.replace(/'/g, "''")}'`;
}

function formatBoolean(value: string, dialect: SqlPlaceholderDialect): string {
	const v = value.trim().toLowerCase();
	const truthy = v === "true" || v === "1" || v === "yes";
	const falsy = v === "false" || v === "0" || v === "no";
	if (!truthy && !falsy) throw new Error(`布尔值无效：${value}`);
	if (dialect === "pgsql") return truthy ? "TRUE" : "FALSE";
	return truthy ? "1" : "0";
}

export function formatLiteral(raw: string, jdbcType: string | null, dialect: SqlPlaceholderDialect): string {
	if (jdbcType && !isKnownJdbcType(jdbcType)) throw new Error(`jdbcType=${jdbcType} 不合法`);
	const value = raw.trim();
	if (value === "" || value.toUpperCase() === "NULL") return "NULL";
	const kind = jdbcTypeKind(jdbcType);
	if (kind === "null") return "NULL";
	if (kind === "number") {
		if (!NUMBER_RE.test(value)) throw new Error(`数字无效：${value}`);
		return value;
	}
	if (kind === "boolean") return formatBoolean(value, dialect);
	if (kind === "string" || kind === "date") return quoteString(value, dialect);
	if (NUMBER_RE.test(value)) return value;
	if (/^(true|false)$/i.test(value)) return formatBoolean(value, dialect);
	return quoteString(value, dialect);
}

export function substitutePlaceholders(
	sql: string,
	values: Record<string, string>,
	dialect: SqlPlaceholderDialect
): string {
	const found = parsePlaceholders(sql);
	let out = sql;
	for (let i = found.length - 1; i >= 0; i--) {
		const p = found[i];
		const literal = formatLiteral(values[p.name] ?? "", p.jdbcType, dialect);
		out = out.slice(0, p.from) + literal + out.slice(p.from + p.raw.length);
	}
	return out;
}

function dummyLiteral(jdbcType: string | null): string {
	const kind = jdbcTypeKind(jdbcType);
	if (kind === "number") return "0";
	if (kind === "boolean") return "TRUE";
	if (kind === "date") return "'1970-01-01'";
	if (kind === "null") return "NULL";
	if (kind === "string") return "''";
	return "1";
}

export function placeholdersToDummySql(sql: string): string {
	const found = parsePlaceholders(sql);
	let out = sql;
	for (let i = found.length - 1; i >= 0; i--) {
		const p = found[i];
		out = out.slice(0, p.from) + dummyLiteral(p.jdbcType) + out.slice(p.from + p.raw.length);
	}
	return out;
}

export function withPlaceholdersProtected(sql: string, fn: (body: string) => string): string {
	const found = parsePlaceholders(sql);
	if (found.length === 0) return fn(sql);
	const tokens = found.map((p, i) => ({p, token: `'__QS_PH_${i}__'`}));
	let protectedSql = sql;
	for (let i = tokens.length - 1; i >= 0; i--) {
		const {p, token} = tokens[i];
		protectedSql = protectedSql.slice(0, p.from) + token + protectedSql.slice(p.from + p.raw.length);
	}
	let out = fn(protectedSql);
	for (const {p, token} of tokens) {
		out = out.split(token).join(p.raw);
	}
	return out;
}

const PARAM_STORE_PREFIX = "quick-sql-param-values:";

export function loadParamValues(snippetId: string): Record<string, string> {
	try {
		const raw = userStorage.getItem(PARAM_STORE_PREFIX + snippetId);
		if (!raw) return {};
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object") return {};
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(parsed)) {
			if (typeof v === "string") out[k] = v;
		}
		return out;
	} catch {
		return {};
	}
}

export function saveParamValues(snippetId: string, values: Record<string, string>): void {
	try {
		userStorage.setItem(PARAM_STORE_PREFIX + snippetId, JSON.stringify(values));
	} catch {
		/* ignore quota / missing localStorage */
	}
}
