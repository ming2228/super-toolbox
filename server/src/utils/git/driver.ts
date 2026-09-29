import {execFile} from "node:child_process";
import {promisify} from "node:util";

const execFileAsync = promisify(execFile);

let systemGitOk: boolean | null = null;

export function clearSystemGitCache(): void {
	systemGitOk = null;
}

export async function hasSystemGit(): Promise<boolean> {
	if (systemGitOk === true) return true;
	try {
		await execFileAsync("git", ["--version"], {timeout: 5000, windowsHide: true});
		systemGitOk = true;
		return true;
	} catch {
		return false;
	}
}

export async function detectDriver(
	probe: () => Promise<boolean> = hasSystemGit
): Promise<"system" | "isomorphic"> {
	return (await probe()) ? "system" : "isomorphic";
}
