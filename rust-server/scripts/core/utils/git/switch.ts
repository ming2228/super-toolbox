import {detectDriver} from "./driver.js";
import {assertBranchName, assertNoOperation, gitOut, previousBranch, protectLocalFiles, resolveWorktree, systemBranches} from "./read.js";
import {remoteInfo, remoteName} from "./remote.js";
import {commitSelection, readSelection} from "./selection.js";
import {stashPush} from "./operations.js";
import {withStashLock} from "./stash.js";

export type SwitchInput = {
	branch: string;
	current?: string | null;
	head?: string;
	version?: string;
	ignoreConfirmed?: boolean;
	untrackedOnly?: boolean;
	save?: "stash" | "temp";
	track?: {remote: string; branch: string; url: string; hash: string};
};

function fail(message: string, statusCode = 409): never {
	throw Object.assign(new Error(message), {statusCode});
}

async function checkTracking(root: string, track: NonNullable<SwitchInput["track"]>) {
	if (typeof track.remote !== "string" || !remoteName.test(track.remote) || typeof track.branch !== "string" ||
		track.branch === "HEAD" || typeof track.url !== "string") fail("远端分支无效", 400);
	assertBranchName(track.branch);
	const ref = "refs/remotes/" + track.remote + "/" + track.branch;
	const current = await remoteInfo(root, track.remote);
	if (!current.url || current.url !== track.url) fail("远端地址已变化，请刷新后重试");
	const [name, hash, sym] = (await gitOut(["-C", root, "for-each-ref", "--count=1",
		"--format=%(refname)%00%(objectname)%00%(symref)", ref])).trim().split("\0");
	if (name !== ref || sym || !hash || hash !== track.hash) fail("远端分支已变化，请刷新后重试");
	return ref;
}

export async function switchBranch(repo: string, input: SwitchInput, worktree?: string) {
	if (typeof input?.branch !== "string") fail("branch 必填", 400);
	const {branch, save} = input;
	assertBranchName(branch);
	if (save !== undefined && save !== "stash" && save !== "temp") fail("请选择有效的保存方式", 400);
	if ((await detectDriver()) === "unavailable") fail("找不到可用的服务端 Git", 400);
	const dir = await resolveWorktree(repo, worktree);
	const root = (await gitOut(["-C", dir, "rev-parse", "--show-toplevel"])).replace(/\r?\n$/, "");
	const execute = () => performSwitch(root, input);
	return save === "stash" ? withStashLock(root, execute) : execute();
}

async function checkClean(root: string, trackedOnly: boolean) {
	const dirty = await gitOut(["--no-optional-locks", "-C", root, "status", "--porcelain=v1", "-z",
		trackedOnly ? "--untracked-files=no" : "--untracked-files=normal", "--ignore-submodules=none"]);
	if (dirty) fail("工作区存在未提交的修改，请先保存到 Stash 或提交后再切换");
}

async function checkRecovery(root: string, head: string, target: string) {
	await checkClean(root, true);
	try {
		await readSelection(root);
		fail("工作区未超出限制，请按常规流程切换分支");
	} catch (error) {
		const e = error as Error & {statusCode?: number};
		if (e.statusCode !== 413 || !e.message.startsWith("工作区过大")) throw error;
	}
	const changes = await gitOut(["-C", root, "diff", "--no-renames", "--name-only", "-z", head, target, "--"]);
	await protectLocalFiles(root, changes);
}

async function performSwitch(root: string, input: SwitchInput) {
	const {branch, track, save} = input;
	const before = await systemBranches(root);
	const recovery = input.untrackedOnly === true;
	if (recovery && (save || track !== undefined || input.ignoreConfirmed !== true || !before.current || !before.head ||
		input.current !== before.current || input.head !== before.head || branch !== await previousBranch(root) || branch === before.current))
		fail("仅可在确认后返回上一个本地分支，请刷新后重试");
	if (input.current !== undefined && (input.current !== before.current || input.head !== before.head))
		fail("当前分支或提交已变化，请刷新后重试");
	if (track) {
		if (branch === "HEAD" || branch === "@" || before.branches.some(name =>
			name === branch || name.startsWith(branch + "/") || branch.startsWith(name + "/"))) {
			fail("本地分支名与已有分支冲突，请使用其他名称");
		}
		await gitOut(["-C", root, "check-ref-format", "refs/heads/" + branch]);
	} else {
		if (!before.branches.includes(branch)) fail("分支不存在", 400);
		if (before.current === branch) return before;
		const trees = await gitOut(["-C", root, "worktree", "list", "--porcelain", "-z"]);
		if (trees.split("\0").includes("branch refs/heads/" + branch)) fail("目标分支已在其他工作树中检出");
	}
	await assertNoOperation(root);
	if (await gitOut(["-C", root, "ls-files", "-u", "-z"])) fail("存在未解决的冲突，请先处理", 400);
	const start = track ? await checkTracking(root, track) : undefined;
	const ref = start ?? "refs/heads/" + branch;
	const resolveTarget = async () => (await gitOut(["-C", root, "rev-parse", "--verify", ref])).trim();
	const target = await resolveTarget();
	if (before.head && (recovery || input.ignoreConfirmed !== true)) {
		// NUL-separated raw records alternate metadata and path. Disable renames to see moved rules as deletions.
		const diff = await gitOut(["-C", root, "diff", "--raw", "-z", "--no-renames", before.head, target,
			"--", ":(glob)**/.gitignore"]);
		const changes = diff.split("\0").filter((line, i) => line && i % 2 === 0);
		if (recovery) {
			if (!changes.some(line => /^:\d+ 100(644|755) .* [AMT]$/.test(line))) fail("上一个分支没有可恢复的 .gitignore");
			await checkRecovery(root, before.head, target);
		} else if (changes.some(line => !line.endsWith(" A"))) {
			fail("忽略规则将变化。目标分支会删除或修改 .gitignore，依赖和构建产物可能变成大量未跟踪文件，导致工作区加载缓慢或超出限制。");
		}
	}
	let expected = before.head;
	let saved = "";
	if (save) {
		if (!before.current || !before.head || input.current !== before.current || input.head !== before.head)
			fail("请先检出有提交的本地分支并确认当前版本");
		const selection = await readSelection(root);
		if (selection.version !== input.version || !selection.files.length || selection.branch !== before.current ||
			selection.head !== before.head || selection.conflicts) fail("工作区或暂存区已变化，请重新确认");
		if (save === "stash") {
			await stashPush(root, "切换分支前保存 " + before.current + " → " + branch, selection.version);
			saved = "修改已保存到 Stash。";
		} else {
			const result = await commitSelection(root, {version:selection.version, title:"temp",
				paths:selection.files.map(file => file.path), stagedOnly:false});
			expected = result.hash;
			saved = "已在 " + before.current + " 创建 temp 提交 " + expected.slice(0,10) + "。";
		}
	}
	try {
		if (track && save) await checkTracking(root, track);
		if (save || recovery) {
			await assertNoOperation(root);
			const now = await systemBranches(root);
			if (now.current !== before.current || now.head !== expected) fail("当前分支或提交已变化，已停止切换");
		}
		await checkClean(root, recovery);
		if (await resolveTarget() !== target) fail("目标分支已变化，请刷新后重试");
		// Create a tracking branch only as part of the checkout, never on a cancelled prompt.
		await gitOut(["-C", root, "switch", "--no-overwrite-ignore", ...(recovery ? ["--no-guess", "--no-recurse-submodules"] : []),
			...(start ? ["--track", "-c", branch, "--", start] : ["--", branch])]);
		return await systemBranches(root);
	} catch (error) {
		if (saved) fail(saved + "请核对当前分支。" + (error as Error).message);
		throw error;
	}
}
