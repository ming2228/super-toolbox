// Git porcelain v2: S<c><m><u>, modes in HEAD/index/worktree, then the two gitlinks.
export function parseSubmodule(fields: string[]) {
	const [kind, xy, flags, headMode, indexMode, workMode, head, index] = fields;
	if (!flags.startsWith("S") && !fields.slice(3, 6).includes("160000")) return;
	const pointer = kind === "1" && /^[.M]{2}$/.test(xy) && flags.startsWith("S") &&
		[headMode,indexMode,workMode].every(mode => mode === "160000");
	return {
		head: pointer ? head : "", index: pointer ? index : "",
		modified: flags[2] === "M", untracked: flags[3] === "U"
	};
}

export type Submodule = NonNullable<ReturnType<typeof parseSubmodule>> & {current?: string | null};

export function submoduleBlock(link?: Submodule) {
	if (!link) return "";
	if (!link.head) return "仅支持已初始化子模块的版本变更，新增、删除、冲突或类型变化请单独处理";
	if (link.current === null) return "无法读取子模块工作区，请确认子模块已初始化且目录有效";
	if (link.modified || link.untracked) return "子模块内有未提交或未跟踪的文件，请先打开子模块处理";
	return "";
}

export type SubmoduleNavigation = {
	children: {name: string; root?: string}[];
	parent?: {root: string; name: string; target?: string};
};
