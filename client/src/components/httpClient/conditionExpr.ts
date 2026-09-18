import type {
	HttpCompareOp,
	HttpConditionExpr,
	HttpConditionGroup,
	HttpConditionLeaf,
	HttpConditionSource
} from "../../http/httpClient.ts";

export function isConditionGroup(value: unknown): value is HttpConditionGroup {
	return Boolean(
		value &&
			typeof value === "object" &&
			"join" in value &&
			Array.isArray((value as {items?: unknown}).items)
	);
}

export function emptyConditionLeaf(phase: "pre" | "post"): HttpConditionLeaf {
	if (phase === "pre") return {source: "url", op: "contains", value: ""};
	return {source: "var", key: "", op: "eq", value: ""};
}

export function emptyConditionGroup(phase: "pre" | "post"): HttpConditionGroup {
	return {join: "and", items: [emptyConditionLeaf(phase)]};
}

export function asConditionGroup(
	value: HttpConditionExpr | undefined,
	phase: "pre" | "post"
): HttpConditionGroup {
	if (!value) return emptyConditionGroup(phase);
	if (isConditionGroup(value)) return value;
	return {join: "and", items: [value]};
}

export function ifOpCondition(
	op: {
		cond?: HttpConditionExpr;
		source?: HttpConditionSource;
		key?: string;
		op?: HttpCompareOp;
		value?: string;
	},
	phase: "pre" | "post"
): HttpConditionExpr {
	if (op.cond) return asConditionGroup(op.cond, phase);
	if (op.source && op.op) {
		const leaf: HttpConditionLeaf = {source: op.source, op: op.op};
		if (op.key !== undefined) leaf.key = op.key;
		if (op.value !== undefined) leaf.value = op.value;
		return {join: "and", items: [leaf]};
	}
	return emptyConditionGroup(phase);
}
