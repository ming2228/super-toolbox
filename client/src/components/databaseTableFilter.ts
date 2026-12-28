import type {DatabaseQuery, TableCondition, TableFilter} from "../../../shared/databaseManager.ts";

export const operators = {
	contains: "包含", excludes: "不包含", eq: "等于", ne: "不等于",
	starts: "开头是", ends: "结尾是", gt: "大于", gte: "大于等于", lt: "小于", lte: "小于等于",
	in: "属于 (IN)", notIn: "不属于 (NOT IN)", between: "介于（含）",
	null: "是 NULL", notNull: "非 NULL", empty: "是空字符串", notEmpty: "非空字符串"
};

export function valueCount(op: TableCondition["op"]) {
	return op === "between" ? 2 : ["null", "notNull", "empty", "notEmpty"].includes(op) ? 0 : 1;
}

export function multiple(op: TableCondition["op"]) {
	return op === "in" || op === "notIn";
}

export function prepareFilter(mode: TableFilter["mode"], rows: TableFilter["conditions"]): {where?: TableFilter; error?: string} {
	if (!rows.length) return {};
	let count = 0;
	function visit(group: TableFilter, depth: number): TableFilter | string {
		if (depth > 3) return "最多嵌套 3 层条件组";
		if (!group.conditions.length) return "请补全条件组";
		const conditions: TableFilter["conditions"] = [];
		for (const row of group.conditions) {
			const link = conditions.length && row.join ? {join:row.join} : {};
			if ("conditions" in row) {
				const child = visit(row, depth + 1);
				if (typeof child === "string") return child;
				conditions.push({...link, ...child});
				continue;
			}
			if (++count > 20) return "最多添加 20 个条件";
			const {column, op, values} = row;
			const args = multiple(op) ? values : values.slice(0, valueCount(op));
			if (args.length > 100) return "每个多值条件最多 100 个值";
			if (args.some(v => Array.from(v).length > 1000)) return "每个值最多 1000 个字符";
			if (!column || args.length < valueCount(op) || args.some(v => !v)) return `请补全第 ${count} 个条件`;
			conditions.push({...link, column, op, values:args});
		}
		return {mode:conditions.length === 1 ? "all" : group.mode, conditions};
	}
	const result = visit({mode, conditions:rows}, 0);
	return typeof result === "string" ? {error:result} : {where:result};
}

function literal(value: string) {
	// Backslashes depend on sql_mode. Hex keeps the copied expression unambiguous.
	if (/[\\\x00-\x1f]/.test(value)) {
		const hex = Array.from(new TextEncoder().encode(value), b => b.toString(16).padStart(2, "0")).join("");
		return "CONVERT(X'" + hex + "' USING utf8mb4)";
	}
	return "'" + value.replaceAll("'", "''") + "'";
}

function expression({column, op, values}: TableCondition) {
	const col = "`" + column.replaceAll("`", "``") + "`";
	const params = values.map(literal);
	const [v, end] = params;
	switch (op) {
		case "contains": return `LOCATE(${v}, CAST(${col} AS CHAR)) > 0`;
		case "excludes": return `LOCATE(${v}, CAST(${col} AS CHAR)) = 0`;
		case "starts": return `LOCATE(${v}, CAST(${col} AS CHAR)) = 1`;
		case "ends": return `LOCATE(REVERSE(${v}), REVERSE(CAST(${col} AS CHAR))) = 1`;
		case "null": return col + " IS NULL";
		case "notNull": return col + " IS NOT NULL";
		case "empty": return `OCTET_LENGTH(${col}) = 0`;
		case "notEmpty": return `OCTET_LENGTH(${col}) > 0`;
		case "between": return `${col} BETWEEN ${v} AND ${end}`;
		case "in": case "notIn": return col + (op === "in" ? " IN (" : " NOT IN (") + params.join(", ") + ")";
		default: return [col, {eq:"=", ne:"<>", gt:">", gte:">=", lt:"<", lte:"<="}[op], v].join(" ");
	}
}

function describe(group: TableFilter, sql: boolean): string {
	const terms: string[][] = [];
	for (const row of group.conditions) {
		const join = row.join ?? (group.mode === "all" ? "and" : "or");
		if (!terms.length || join === "or") terms.push([]);
		const part = "conditions" in row ? "(" + describe(row, sql) + ")" : sql ? expression(row) :
			row.column + " " + operators[row.op] + row.values.map(v => "「" + v + "」").join(multiple(row.op) ? "、" : " 至 ");
		terms[terms.length - 1].push(part);
	}
	return terms.map(term => {
		const text = term.join(sql ? " AND " : " 且 ");
		return terms.length > 1 && term.length > 1 ? "(" + text + ")" : text;
	}).join(sql ? " OR " : " 或 ");
}

export function filterSql(where: TableFilter) {
	return "WHERE " + describe(where, true);
}

export function filterSummary({where, filterColumn, filter}: Omit<DatabaseQuery, "page" | "size">) {
	if (!where) return filterColumn && filter ? `${filterColumn} 包含「${filter}」` : undefined;
	return describe(where, false);
}
