import {execFile} from "../../../storage/git.js";

// The Rust host pins and validates a specific executable per request. Never
// reuse an earlier account's availability result after a switch or removal.
export async function hasSystemGit(): Promise<boolean> {
	try {
		await execFile("git", ["--version"]);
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
