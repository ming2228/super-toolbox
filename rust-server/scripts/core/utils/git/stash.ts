import fs, {Buffer} from "../../../storage/git.js";
import {assertNoOperation, gitIn, gitOut, systemBranches} from "./read.js";
import {fileStat} from "./selection.js";
import {redactGitText} from "./redact.js";

function fail(message: string, statusCode = 400): never {
	throw Object.assign(new Error(message), {statusCode});
}

export async function stashes(root: string) {
	const text = await gitOut(["-C", root, "stash", "list", "--format=%H%x09%P%x09%ct%x09%gs"]);
	return text.split("\n").filter(Boolean).map((line, index) => {
		const [hash, parents, stamp, ...message] = line.split("\t");
		const [base, staged, extra] = parents.split(" ");
		const subject = redactGitText(message.join("\t"));
		const branch = /^(?:WIP on|On) ([^:]+):/.exec(subject)?.[1] ?? "";
		return {hash, index, subject, branch, time: Number(stamp), base, staged, extra};
	});
}
type Entry = Awaited<ReturnType<typeof stashes>>[number];
type Kind = "tracked" | "index" | "untracked";
type Change = {status: string; mode: string; oid: string};
type Changes = Map<string, Change>;
type Snapshot = Record<Kind, Changes>;

export function findStash(entries: Entry[], hash: string | undefined, index?: number) {
	const entry = index === undefined ? entries.find(item => item.hash === hash) : entries[index];
	if (!entry || entry.hash !== hash || !entry.staged) fail("Stash 记录已变化，请刷新后重试", 409);
	return entry;
}

// All linked worktrees share the stash reflog. Serialize the whole check/apply/drop
// sequence across service workers. Other Git clients do not honor this advisory lock.
export async function withStashLock<T>(root: string, run: () => Promise<T>) {
	const dir = (await gitOut(["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"])).replace(/\r?\n$/, "");
	const lock = fs.join(dir, "toolbox-stash.lock");
	try {
		fs.writeFileSync(lock, Buffer.alloc(0), {flag: "wx", mode: 0o644});
	} catch {
		fail("无法获取 Stash 操作锁，请稍后重试或检查 Git 目录权限及 toolbox-stash.lock", 409);
	}
	try {
		return await run();
	} finally {
		fs.rmSync(lock);
	}
}

export async function dropStash(root: string, hash: string, index: number) {
	// Git only accepts a reflog position for drop. Recheck it even after a successful apply.
	findStash(await stashes(root), hash, index);
	await gitOut(["-C", root, "stash", "drop", "stash@{" + index + "}"]);
}

// diff-tree --stdin echoes our non-revision marker lines in front of the next
// raw header. Only parse markers there, never inside a NUL-delimited file name.
function parseRaw(text: string): Changes[] {
	if (text.includes("\uFFFD")) fail("文件路径编码无法安全识别");
	const groups: Changes[] = [];
	const fields = text.split("\0");
	for (let i = 0; i < fields.length; i += 2) {
		let header = fields[i];
		while (header.startsWith("@\n")) {
			groups.push(new Map());
			header = header.slice(2);
		}
		if (!header) break;
		const [, mode, , oid, status] = header.split(" ");
		if (!status || !fields[i + 1]) fail("无法解析 Stash 文件列表");
		if (!groups.length) groups.push(new Map());
		groups[groups.length - 1].set(fields[i + 1], {mode, oid, status});
	}
	return groups;
}

const rawOptions = ["--no-renames", "--raw", "--no-abbrev", "-z", "--no-ext-diff", "--no-textconv"];

// Read the worktree, index and optional untracked parent in a single Git process.
async function snapshots(root: string, entries: Entry[]): Promise<Snapshot[]> {
	if (!entries.length) return [];
	const input = entries.map(({hash, base, staged, extra}) =>
		`@\n${hash} ${base}\n@\n${staged} ${base}\n@\n` + (extra ? extra + "\n" : "")).join("");
	const raw = await gitIn(["-C", root, "diff-tree", "--stdin", "--root", "--no-commit-id", "-r", ...rawOptions], input);
	const groups = parseRaw(raw);
	if (groups.length !== entries.length * 3) fail("Stash 文件列表不完整");
	return entries.map((_, i) => ({tracked: groups[i * 3], index: groups[i * 3 + 1], untracked: groups[i * 3 + 2]}));
}

function same(a: Change, b?: Change) {
	return a.mode === b?.mode && a.oid === b.oid;
}

function filesOf(snapshot: Snapshot) {
	const files: {kind: Kind; path: string; status: string}[] = [];
	for (const kind of ["tracked", "index", "untracked"] as const) {
		for (const [path, change] of snapshot[kind]) {
			if (kind === "index" && same(change, snapshot.tracked.get(path))) continue;
			files.push({path, kind, status: change.status});
		}
	}
	return files;
}

async function restoreBlocked(root: string) {
	try {
		await assertNoOperation(root);
	} catch (err) {
		return (err as Error).message;
	}
	const status = await gitOut(["--no-optional-locks", "-C", root, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"]);
	return status ? "存在未提交的修改，请先提交或保存到 Stash" : "";
}

export async function stashView(root: string, view: string, query: Record<string, string | undefined>) {
	const entries = await stashes(root);
	if (view === "list") {
		const {current, head} = await systemBranches(root);
		const blocked = current && head ? await restoreBlocked(root) : "请先检出有提交的本地分支";
		const data = await snapshots(root, entries);
		return {current, head: head ?? null, restoreBlocked: blocked,
			stashes: entries.map(({hash, index, subject, branch, time}) => ({
				hash, index, subject, branch, time, fileCount: new Set(filesOf(data[index]).map(file => file.path)).size
			}))};
	}
	const entry = findStash(entries, query.hash);
	const files = filesOf((await snapshots(root, [entry]))[0]);
	if (view === "files") return {files};
	const file = files.find(item => item.path === query.path && item.kind === query.kind);
	if (!file) fail("请选择这条 Stash 中的文件");
	const range = file.kind === "untracked" ? ["diff-tree", "--root", "-r", "-p", "--no-commit-id", entry.extra]
		: ["diff", entry.base, file.kind === "index" ? entry.staged : entry.hash];
	// A literal path still matches descendants. When a file becomes a directory
	// (or vice versa), the descendants have the opposite change type.
	const diff = await gitOut(["--literal-pathspecs", "-C", root, "-c", "core.quotepath=false", ...range,
		"--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--diff-filter=" + file.status, "--", file.path]);
	return {diff};
}

// Compare Git blob IDs and modes, including the index and untracked tree.
// hash-object without -w never saves blobs or changes the real index.
async function liveSnapshot(root: string): Promise<Snapshot | undefined> {
	const args = ["--no-optional-locks", "-C", root, "diff", ...rawOptions];
	const [tracked = new Map<string, Change>()] = parseRaw(await gitOut([...args, "HEAD", "--"]));
	const [index = new Map<string, Change>()] = parseRaw(await gitOut([...args, "--cached", "HEAD", "--"]));
	const untracked: Changes = new Map();
	const others = await gitOut(["-C", root, "ls-files", "--others", "--exclude-standard", "-z"]);
	for (const name of others.split("\0").filter(Boolean)) untracked.set(name, {status: "A", mode: "", oid: ""});
	let batch: [string, Change][] = [];
	let length = 0;
	async function flush() {
		if (!batch.length) return;
		const ids = (await gitOut(["-C", root, "hash-object", "--", ...batch.map(([name]) => name)])).trim().split("\n");
		batch.forEach(([, change], i) => change.oid = ids[i]);
		batch = [];
		length = 0;
	}
	for (const [name, change] of [...tracked, ...untracked]) {
		if (change.status === "D" || /[^0]/.test(change.oid)) continue;
		if (name.endsWith("/")) return;
		const stat = fileStat(root, name);
		if (stat?.isSymbolicLink()) {
			change.mode = "120000";
			change.oid = (await gitIn(["-C", root, "hash-object", "--stdin"], fs.readlinkSync(fs.join(root, name)))).trim();
		} else if (stat?.isFile()) {
			if (!change.mode) change.mode = stat.executable ? "100755" : "100644";
			if (length + name.length > 12000) await flush();
			batch.push([name, change]);
			length += name.length + 3;
		} else return;
	}
	await flush();
	return {tracked, index, untracked};
}

export async function duplicateStash(root: string, entries: Entry[], head: string) {
	const candidates = entries.filter(entry => entry.base === head);
	if (!candidates.length) return;
	const live = await liveSnapshot(root);
	if (!live) return;
	const data = await snapshots(root, candidates);
	const matches = candidates.filter((_, i) => (["tracked", "index", "untracked"] as const).every(kind => {
		const stored = data[i][kind];
		return stored.size === live[kind].size && [...stored].every(([path, change]) => same(change, live[kind].get(path)));
	}));
	if (!matches.length) return;
	const {index, hash, subject} = matches[0];
	return {index, hash, subject, count: matches.length};
}
