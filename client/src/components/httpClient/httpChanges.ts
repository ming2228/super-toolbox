import type {HttpAccess, HttpChange} from "../../http/httpClient.ts";

export function canAddHttpChild(node?: HttpAccess) {
	return !!node && !node.pathOnly && (!node.shared || !!node.editor);
}

const fields = new Map(Object.entries({
	create: "新增", name: "名称", method: "方法", url: "地址", path: "路径参数", query: "查询参数",
	headers: "请求头", bodyText: "请求体", bodyMode: "请求体类型", preOps: "前置操作", postOps: "后置操作",
	formItems: "表单", description: "描述", bodyExample: "请求示例", exampleBody: "响应示例",
	variables: "变量", auth: "认证凭据", authMode: "认证方式", exampleStatus: "响应状态码", exampleHeaders: "响应头示例", assertions: "断言",
	preScript: "前置脚本", postScript: "后置脚本", timeoutMs: "超时（毫秒）",
	skipInheritHeaders: "跳过继承的请求头", skipInheritPre: "跳过继承的前置操作", skipInheritPost: "跳过继承的后置操作"
}));

export function fieldLabel({field, parameter}: Pick<HttpChange, "field" | "parameter">) {
	return (fields.get(field) ?? field) + (parameter ? " · " + parameter : "");
}

export function matchesField(change: Pick<HttpChange, "path" | "field" | "parameter">, query: string) {
	const haystack = [...change.path, fieldLabel(change), change.field].join(" ").toLowerCase();
	return query.toLowerCase().trim().split(/\s+/).every(word => haystack.includes(word));
}

type ChangeNode = {key: string; title: string; children?: ChangeNode[]; isLeaf?: boolean};

export function buildChanges(changes: HttpChange[]) {
	const roots: ChangeNode[] = [];
	const groups = new Map<string, ChangeNode>();
	const leaves = new Map<string, HttpChange>();
	const creates = new Map<string, HttpChange>();
	for (const change of changes) {
		if (change.field === "create") creates.set(change.id, change);
		let children = roots;
		for (let i = 0; i < change.path.length; i++) {
			const key = "path:" + JSON.stringify((change.pathIds ?? change.path).slice(0, i + 1));
			let group = groups.get(key);
			if (!group) {
				group = {key, title: change.path[i], children: []};
				groups.set(key, group);
				children.push(group);
			}
			children = group.children!;
		}
		const key = "field:" + change.key;
		leaves.set(key, change);
		children.push({key, title: (change.conflict ? "⚠ 冲突 · " : "") + fieldLabel(change), isLeaf: true});
	}
	// A newly added request cannot exist without its newly added ancestors.
	function selection(checked: string[], includeParents = true) {
		const result = new Set<string>();
		for (const key of checked) {
			let change = leaves.get(key);
			while (change && !result.has(change.key)) {
				result.add(change.key);
				if (!includeParents) break;
				change = change.field === "create" ? creates.get(change.parentId ?? "") : creates.get(change.id) ?? creates.get(change.parentId ?? "");
			}
		}
		return [...result];
	}
	return {roots, leaves, selection};
}

const structured = new Set(["exampleHeaders", "preOps", "postOps", "assertions", "skipInheritHeaders", "skipInheritPre", "skipInheritPost"]);

export function fieldUsesJson(field: string) {
	return structured.has(field) || field === "exampleStatus" || field === "timeoutMs";
}

export function overrideValue(field: string, text: string) {
	if (!fieldUsesJson(field)) return text;
	const value = JSON.parse(text);
	if (value === null && (field === "exampleStatus" || field === "exampleHeaders")) return null;
	if (field === "exampleStatus" || field === "timeoutMs") {
		if (!Number.isInteger(value) || value <= 0) throw Error("请输入正整数");
	} else if (field === "exampleHeaders") {
		if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("请输入 JSON 对象");
	} else if (!Array.isArray(value)) throw Error("请输入 JSON 数组");
	return value;
}

// An untouched placeholder in a shared editor must never become a personal override.
export function sharedPatch<T extends object>(patch: T, saved: string): Partial<T> {
	const base = JSON.parse(saved);
	return Object.fromEntries(Object.entries(patch).filter(([field, value]) =>
		JSON.stringify(value) !== JSON.stringify(base[field])
	)) as Partial<T>;
}
