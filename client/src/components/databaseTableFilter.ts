import type {DatabaseQuery, TableCondition, TableFilter} from "../../../shared/databaseManager.ts";

export const operators = {
	contains: "包含", excludes: "不包含", eq: "等于", ne: "不等于",
	starts: "开头是", ends: "结尾是", gt: "大于", gte: "大于等于", lt: "小于", lte: "小于等于",
	between: "介于（含）", null: "是 NULL", notNull: "非 NULL", empty: "是空字符串", notEmpty: "非空字符串"
};

export function valueCount(op: TableCondition["op"]) {
	return op === "between" ? 2 : ["null", "notNull", "empty", "notEmpty"].includes(op) ? 0 : 1;
}

export function prepareFilter(mode: TableFilter["mode"], rows: TableCondition[]): {where?: TableFilter; error?: string} {
	if (rows.length === 1 && rows[0].op === "contains" && !rows[0].values[0]) return {};
	const conditions: TableCondition[] = [];
	for (const {column, op, values} of rows) {
		const args = values.slice(0, valueCount(op));
		if (!column || args.length !== valueCount(op) || args.some(value => !value)) {
			return {error: `请补全第 ${conditions.length + 1} 个条件`};
		}
		conditions.push({column, op, values: args});
	}
	return {where: {mode: rows.length === 1 ? "all" : mode, conditions}};
}

export function filterSummary({where, filterColumn, filter}: Omit<DatabaseQuery, "page" | "size">) {
	if (!where) return filterColumn && filter ? `${filterColumn} 包含「${filter}」` : undefined;
	return where.conditions.map(({column, op, values}) =>
		`${column} ${operators[op]}${values.map(value => `「${value}」`).join(" 至 ")}`
	).join(where.mode === "all" ? " 且 " : " 或 ");
}
