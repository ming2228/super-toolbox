import {execFile} from "../../../storage/git.js";

let systemGitOk: boolean | null = null;

export function clearSystemGitCache(): void {
	systemGitOk = null;
}

export async function hasSystemGit(): Promise<boolean> {
	if (systemGitOk === true) return true;
	try {
		await execFile("git", ["--version"]);
		systemGitOk = true;
		return true;
	} catch {
		return false;
	}
}

export async function detectDriver(
	probe: () => Promise<boolean> = hasSystemGit
): Promise<"system" | "unavailable"> {
	return (await probe()) ? "system" : "unavailable";
}
