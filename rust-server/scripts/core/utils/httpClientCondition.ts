import type {
	HttpCompareOp,
	HttpConditionExpr,
	HttpConditionGroup,
	HttpConditionLeaf,
	HttpConditionSource,
	HttpIfThen,
	HttpOp
} from "./httpClientTypes.js";

export const MAX_IF_BLOCK_DEPTH = 50;

export const IF_BLOCK_CHILD_TYPES = new Set<HttpOp["type"]>([
	"wait",
	"setVar",
	"setHeader",
	"sendRequest",
	"print",
	"script",
	"ifBlock",
	"if"
]);

export function isConditionGroup(value: unknown): value is HttpConditionGroup {
	return Boolean(
		value &&
			typeof value === "object" &&
			"join" in value &&
			Array.isArray((value as {items?: unknown}).items)
	);
}

function asLeaf(value: unknown): HttpConditionLeaf {
	const row = value && typeof value === "object" ? (value as Partial<HttpConditionLeaf>) : {};
	const leaf: HttpConditionLeaf = {
		source: (row.source as HttpConditionSource) || "var",
		op: (row.op as HttpCompareOp) || "eq"
	};
	if (row.key !== undefined) leaf.key = row.key;
	if (row.value !== undefined) leaf.value = row.value;
	return leaf;
}

export function normalizeConditionExpr(raw: unknown): HttpConditionExpr {
	if (isConditionGroup(raw)) {
		return {
			join: raw.join === "or" ? "or" : "and",
			items: raw.items.map((item) => (isConditionGroup(item) ? normalizeConditionExpr(item) : asLeaf(item)))
		};
	}
	return {join: "and", items: [asLeaf(raw)]};
}

export function conditionFromIf(op: {
	type: "if";
	then: HttpIfThen;
	cond?: HttpConditionExpr;
	source?: HttpConditionSource;
	key?: string;
	op?: HttpCompareOp;
	value?: string;
}): HttpConditionExpr {
	if (op.cond) return normalizeConditionExpr(op.cond);
	if (op.source && op.op) {
		return normalizeConditionExpr({
			source: op.source,
			key: op.key,
			op: op.op,
			value: op.value
		});
	}
	return {join: "and", items: []};
}
