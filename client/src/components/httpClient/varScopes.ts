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
