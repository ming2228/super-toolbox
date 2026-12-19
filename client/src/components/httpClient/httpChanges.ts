import type {HttpAccess, HttpChange} from "../../http/httpClient.ts";

export function canAddHttpChild(node?: HttpAccess) {
	return !!node && !node.pathOnly && (!node.shared || !!node.editor);
}

const fields = new Map(Object.entries({
	create: "新增", name: "名称", method: "方法", url: "地址", path: "路径参数", query: "查询参数",
	headers: "请求头", bodyText: "请求体", bodyMode: "请求体类型", preOps: "前置操作", postOps: "后置操作",
	formItems: "表单", description: "描述", bodyExample: "请求示例", exampleBody: "响应示例",
	authMode: "认证方式", exampleStatus: "响应状态码", exampleHeaders: "响应头示例", assertions: "断言",
	preScript: "前置脚本", postScript: "后置脚本", timeoutMs: "超时（毫秒）",
	skipInheritHeaders: "跳过继承的请求头", skipInheritPre: "跳过继承的前置操作", skipInheritPost: "跳过继承的后置操作"
}));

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
		children.push({key, title: (change.conflict ? "⚠ 冲突 · " : "") + (fields.get(change.field) ?? change.field) + (change.parameter ? " · " + change.parameter : ""), isLeaf: true});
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
