import type {GitTool} from "../../http/gitEnvironment.ts";

export function gitCapabilities(tool?: GitTool) {
	const has = (name: string) => !!tool?.capabilities.includes(name);
	const basic = has("basic");
	const absolute = basic && has("absolute");
	const mergeBase = basic && has("mergeBase");
	return {
		basic,
		commit: absolute && has("commit"),
		switch: basic && has("switch"),
		restore: basic && has("restore"),
		merge: basic && has("merge"),
		cherryPick: mergeBase,
		stashWrite: absolute,
		stashApply: absolute && mergeBase,
	};
}

export function unsupportedActions(tool?: GitTool) {
	const caps = gitCapabilities(tool);
	if (!caps.basic) return "仓库操作";
	return [
		!caps.commit && "选择文件提交",
		!caps.switch && "切换分支",
		!caps.restore && "放弃修改",
		!caps.merge && "合并分支",
		!caps.cherryPick && "Cherry-pick",
		!caps.stashWrite ? "写入 Stash" : !caps.stashApply && "恢复 Stash",
	].filter(Boolean).join("、");
}
