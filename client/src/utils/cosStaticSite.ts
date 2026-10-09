import {validateSitePath} from "../../../server/src/shared/cosStaticSite.ts";

export function selectedSitePaths(files: Array<{name: string; webkitRelativePath: string}>): string[] {
	if (!files.length) return [];
	const root = files[0].webkitRelativePath.split("/")[0];
	const seen = new Set<string>();
	return files.map(file => {
		if (!file.webkitRelativePath || !file.webkitRelativePath.startsWith(root + "/")) throw new Error("请选择同一个打包目录");
		const path = validateSitePath(file.webkitRelativePath.slice(root.length + 1));
		if (seen.has(path)) throw new Error(`重复的文件路径：${path}`);
		seen.add(path);
		return path;
	});
}
