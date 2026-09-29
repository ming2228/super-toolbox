export type GitCommitRow = {
	hash: string;
	parents: string[];
	author: string;
	date: string;
	subject: string;
	refs: string[];
};

export type GitFileChange = {path: string; status: "A" | "M" | "D" | "R"; oldPath?: string};

export type GitWorktreeInfo = {path: string; head: string; branch: string | null; detached: boolean};

export function parseGitLog(text: string): GitCommitRow[] {
	return text
		.split("\x1e")
		.map((record) => record.trim())
		.filter(Boolean)
		.map((record) => {
			const [hash, parents, author, date, refs, subject] = record.split("\x1f");
			return {
				hash: hash ?? "",
				parents: (parents ?? "").split(" ").filter(Boolean),
				author: author ?? "",
				date: date ?? "",
				refs: (refs ?? "").split(", ").filter(Boolean),
				subject: subject ?? ""
			};
		})
		.filter((row) => row.hash.length > 0);
}

export function parseNameStatus(text: string): GitFileChange[] {
	const out: GitFileChange[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		const [status, ...rest] = line.split("\t");
		const code = status[0] as GitFileChange["status"];
		if (code === "R" && rest.length >= 2) {
			out.push({status: "R", oldPath: rest[0], path: rest[1]});
		} else if (rest[0] && (code === "A" || code === "M" || code === "D")) {
			out.push({status: code, path: rest[0]});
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
