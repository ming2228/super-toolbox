import fs from "../../../storage/git.js";
import path from "../../../storage/git.js";
import {execFile, type Stats} from "../../../storage/git.js";
import {detectDriver} from "./driver.js";

function fail(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

function canonicalRepoPath(gitTop: string): string {
	return fs.realpathSync.native(path.resolve(gitTop));
}

export function assertRepoFilePath(filePath: string): string {
	if (!filePath || path.isAbsolute(filePath) || filePath.split(/[/\\]/).includes("..")) {
		throw fail(400, "路径不合法");
	}
	return filePath;
}

export async function resolveWorktreeRoot(inputPath: string): Promise<string> {
	const resolved = path.resolve(inputPath);
	if (!fs.existsSync(resolved)) throw fail(400, `目录不存在：${resolved}`);
	let stat: Stats;
	try {
		stat = fs.statSync(resolved);
	} catch (err) {
		const code = (err as {code?: string}).code;
		if (code === "EACCES" || code === "EPERM") throw fail(400, "没有权限");
		throw fail(400, `目录不存在：${resolved}`);
	}
	if (!stat.isDirectory()) throw fail(400, `路径不是目录：${resolved}`);

	if ((await detectDriver()) === "unavailable") throw fail(400, "找不到可用的本机 Git");
	try {
		const {stdout} = await execFile("git", ["-C", resolved, "rev-parse", "--show-toplevel"]);
		return canonicalRepoPath(stdout.trim());
	} catch {
		throw fail(400, "不是 Git 仓库");
	}
}
