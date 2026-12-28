export function locationIssue(result: unknown) {
	if (!result || typeof result !== "object" || !("reason" in result)) return;
	if (result.reason === "GIT_REPO_MISSING") return "missing";
	if (result.reason === "GIT_REPO_PERMISSION") return "permission";
}

export function displayPath(path: string) {
	return path.replace(/^\\\\\?\\(?=[A-Za-z]:[\\/])/, "");
}

// Paths belong to the service host, which can use a different OS than the browser.
export function repoLocation(path: string) {
	const value = displayPath(path);
	const index = Math.max(value.lastIndexOf("/"), value.startsWith("/") ? -1 : value.lastIndexOf("\\"));
	const parent = value.slice(0, index === 0 || index === 2 && value[1] === ":" ? index + 1 : index);
	return {parent, name:value.slice(index + 1)};
}
