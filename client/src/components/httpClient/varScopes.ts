import type {HttpOp} from "../../http/httpClient.ts";

export type VarScope = "temp" | "env" | "collection";

export function varScopeSelectOptions(allowCollection: boolean): {value: VarScope; label: string}[] {
	const options: {value: VarScope; label: string}[] = [
		{value: "temp", label: "临时"},
		{value: "env", label: "环境"}
	];
	if (allowCollection) options.push({value: "collection", label: "集合"});
	return options;
}

export function coerceVarScope(scope: VarScope, allowCollection: boolean): VarScope {
	if (!allowCollection && scope === "collection") return "temp";
	return scope;
}

export function coerceOpsCollectionScope(ops: HttpOp[], allowCollection: boolean): HttpOp[] {
	if (allowCollection) return ops;
	return ops.map((op) => {
		if (op.type === "setVar" && op.scope === "collection") return {...op, scope: "temp"};
		if (op.type === "extract" && op.scope === "collection") return {...op, scope: "temp"};
		if (op.type === "ifBlock") {
			return {
				...op,
				branches: op.branches.map((branch) => ({
					...branch,
					ops: coerceOpsCollectionScope(branch.ops, false)
				}))
			};
		}
		if (op.type === "sendRequest") {
			return {
				...op,
				...(op.extracts
					? {
							extracts: op.extracts.map((extract) =>
								extract.scope === "collection" ? {...extract, scope: "temp" as const} : extract
							)
						}
					: {}),
				...(op.ops
					? {
							ops: op.ops.map((child) =>
								child.kind === "extract" && child.scope === "collection"
									? {...child, scope: "temp" as const}
									: child
							)
						}
					: {})
			};
		}
		return op;
	});
}
