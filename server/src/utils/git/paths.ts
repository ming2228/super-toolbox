import fs from "fs";
import path from "path";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import git from "isomorphic-git";
import {detectDriver} from "./driver.js";

const execFileAsync = promisify(execFile);

function fail(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

/** Match git's physical toplevel to the path spelling the caller used (e.g. /var vs /private/var on macOS). */
function alignGitTopWithInput(resolved: string, gitTop: string): string {
	const topReal = fs.realpathSync.native(path.resolve(gitTop));
	let dir = path.resolve(resolved);
	for (;;) {
		try {
			if (fs.realpathSync.native(dir) === topReal) return dir;
		} catch {
			/* ignore inaccessible parents */
		}
		const parent = path.dirname(dir);
		if (parent === dir) return path.resolve(gitTop);
		dir = parent;
	}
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
	let stat: fs.Stats;
	try {
		stat = fs.statSync(resolved);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "EACCES" || code === "EPERM") throw fail(400, "没有权限");
		throw fail(400, `目录不存在：${resolved}`);
	}
	if (!stat.isDirectory()) throw fail(400, `路径不是目录：${resolved}`);

	const driver = await detectDriver();
	if (driver === "system") {
		try {
			const {stdout} = await execFileAsync("git", ["-C", resolved, "rev-parse", "--show-toplevel"], {
				timeout: 5000,
				windowsHide: true
			});
			return alignGitTopWithInput(resolved, stdout.trim());
		} catch (err) {
			const stderr = String((err as {stderr?: string}).stderr ?? "");
			if (/not a git repository/i.test(stderr)) throw fail(400, "不是 Git 仓库");
			throw fail(400, "不是 Git 仓库");
		}
	}
	try {
		return path.resolve(await git.findRoot({fs, filepath: resolved}));
	} catch {
		throw fail(400, "不是 Git 仓库");
	}
}
