export type GitCommitRow = {
	hash: string;
	parents: string[];
	author: string;
	date: string;
	subject: string;
	body: string;
	refs: string[];
};

export type GitFileChange = {path: string; status: "A" | "M" | "D" | "R" | "T"; oldPath?: string};

export type GitWorktreeInfo = {path: string; head: string; branch: string | null; detached: boolean};

export function parseGitLog(text: string): GitCommitRow[] {
	return text
		.split("\x1e")
		.map((record) => record.trim())
		.filter(Boolean)
		.map((record) => {
			const [hash, parents, author, date, refs, subject, body] = record.split("\x1f");
			return {
				hash: hash ?? "",
				parents: (parents ?? "").split(" ").filter(Boolean),
				author: author ?? "",
				date: date ?? "",
				refs: (refs ?? "").split(", ").filter(Boolean),
				subject: (subject ?? "").trim(),
				body: (body ?? "").trim()
			};
		})
		.filter((row) => row.hash.length > 0);
}

function foldStatus(indexStatus: string, worktreeStatus: string): GitFileChange["status"] {
	if (indexStatus === "?" || worktreeStatus === "?") return "A";
	if (indexStatus === "A" || worktreeStatus === "A") return "A";
	if (indexStatus === "D" || worktreeStatus === "D") return "D";
	return "M";
}

/** `git status --porcelain=v1 -z`: rename records are `R  new\\0old\\0`. */
export function parseStatusPorcelain(text: string): GitFileChange[] {
	const parts = text.split("\0");
	if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
	const out: GitFileChange[] = [];
	for (let i = 0; i < parts.length; i++) {
		const entry = parts[i];
		if (entry.length < 4) continue;
		const indexStatus = entry[0];
		const worktreeStatus = entry[1];
		const filePath = entry.slice(3);
		if (!filePath) continue;
		if (indexStatus === "R" || indexStatus === "C") {
			const nextPath = parts[++i];
			if (!nextPath) continue;
			out.push({path: filePath, status: "R", oldPath: nextPath});
			continue;
		}
		out.push({path: filePath, status: foldStatus(indexStatus, worktreeStatus)});
	}
	return out;
}

/** Parse `git diff-tree --name-status -z` without quoting or delimiter ambiguity. */
export function parseNameStatus(text: string): GitFileChange[] {
	const parts = text.split("\0");
	const out: GitFileChange[] = [];
	for (let i = 0; i < parts.length; ) {
		const code = parts[i++][0];
		if (!code) continue;
		const firstPath = parts[i++];
		if (code === "R" || code === "C") {
			const nextPath = parts[i++];
			if (firstPath && nextPath) out.push({status: "R", oldPath: firstPath, path: nextPath});
		} else if (firstPath && (code === "A" || code === "M" || code === "D" || code === "T")) {
			out.push({status: code, path: firstPath});
		}
	}
	return out;
}

export function parseWorktreeList(text: string): GitWorktreeInfo[] {
	const blocks = text
		.split(/\n\s*\n/)
		.map((b) => b.trim())
		.filter((block) => block && !block.split("\n").some((line) => line.startsWith("prunable")));
	return blocks.map((block) => {
		let worktree = "";
		let head = "";
		let branch: string | null = null;
		let detached = false;
		for (const line of block.split("\n")) {
			if (line.startsWith("worktree ")) worktree = line.slice("worktree ".length);
			else if (line.startsWith("HEAD ")) head = line.slice("HEAD ".length);
			else if (line.startsWith("branch ")) {
				const ref = line.slice("branch ".length);
				branch = ref.replace(/^refs\/heads\//, "");
			} else if (line === "detached") detached = true;
		}
		return {path: worktree, head, branch: detached ? null : branch, detached};
	});
}
