import {Result} from "../../entity/Result.js";
import type {Router, RouteRequest} from "../../router.js";
import fs from "../../../storage/git.js";
import {getGitRepo} from "./repoStore.js";
import {hasUnstagedChanges, protectLocalFiles, assertNoOperation, gitOut, resolveWorktree, systemBranches} from "./read.js";
import {readSelection} from "./selection.js";
import {redactGitText} from "./redact.js";
import {dropStash, duplicateStash, findStash, stashes, stashView, withStashLock} from "./stash.js";

const actions = ["branches/create", "branches/rename", "branches/delete", "stash/push", "stash/apply", "stash/pop", "stash/drop",
	"cherry-pick", "cherry-pick/continue", "cherry-pick/abort"] as const;
type Action = typeof actions[number];
type Body = {version?: string; branch: string; head: string; source?: string; sourceHead?: string; expectedUpstream?: string; name?: string; message?: string; hash?: string; index?: number; commit?: string};

function fail(message: string, statusCode = 400): never {
	throw Object.assign(new Error(message), {statusCode});
}

async function branches(root: string) {
	const text = await gitOut(["-C", root, "for-each-ref", "--format=%(objectname) %(refname:lstrip=2)", "refs/heads"]);
	return text.split("\n").filter(Boolean).map(line => {
		const [hash, name] = line.split(" ");
		return {hash, name};
	});
}

async function branchAction(root: string, action: Action, body: Body) {
	const {source, sourceHead, name} = body;
	const refs = await branches(root);
	const selected = refs.find(ref => ref.name === source);
	if (!selected || selected.hash !== sourceHead || !source || source.startsWith("-")) fail("所选分支已变化，请刷新后重试", 409);
	if (action === "branches/delete") {
		if (refs.length < 2) fail("不能删除最后一个本地分支");
		if (body.expectedUpstream !== undefined) {
			// A custom fetch refspec can map a differently named remote branch to this tracking ref.
			const info = await gitOut(["-C", root, "for-each-ref",
				"--format=%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)", "refs/heads/" + source]);
			const [ref, remote, target] = info.trim().split("\0");
			if (ref !== "refs/remotes/" + body.expectedUpstream || !remote || !target?.startsWith("refs/heads/") ||
				remote + "/" + target.slice("refs/heads/".length) !== body.expectedUpstream) {
				fail("上游分支已变化或映射不一致，请刷新后重新确认", 409);
			}
		}
		if (source === body.branch) fail("不能删除当前分支");
		// branch -d can consider a branch merged into its upstream even when it is absent from HEAD.
		if ((await gitOut(["-C", root, "merge-base", sourceHead, body.head])).trim() !== sourceHead) {
			fail("所选分支尚未合入当前分支，不能删除");
		}
		await gitOut(["-C", root, "branch", "-d", "--", source]);
		return;
	}
	if (typeof name !== "string" || !name || name === "HEAD" || name === "@" || name.startsWith("-") || /[\s\0]/.test(name)) fail("请输入有效分支名");
	// Validate the literal ref, avoiding check-ref-format --branch's expansion of @{-n}.
	await gitOut(["-C", root, "check-ref-format", "refs/heads/" + name]).catch(() => fail("分支名不合法"));
	if (refs.some(ref => ref.name === name)) fail("分支已存在");
	if (action === "branches/create") {
		await gitOut(["-C", root, "branch", "--no-track", "--", name, sourceHead]);
	} else {
		const checkedOut = await gitOut(["-C", root, "worktree", "list", "--porcelain", "-z"]);
		if (source !== body.branch && checkedOut.split("\0").includes("branch refs/heads/" + source)) fail("分支已在其他工作树中检出，不能重命名");
		await gitOut(["-C", root, "branch", "-m", "--", source, name]);
	}
}

export async function stashPush(root: string, message?: string, version?: string) {
	if (message !== undefined && (typeof message !== "string" || /[\0\r\n]/.test(message))) fail("Stash 说明只能是一行");
	// Stash resets to HEAD after saving. A staged deletion can hide a local, ignored replacement.
	const cached = await gitOut(["-C", root, "diff", "--cached", "--ignore-submodules=none", "--name-only", "--no-renames", "-z", "HEAD", "--"]);
	const working = await gitOut(["-C", root, "diff", "--ignore-submodules=none", "--name-only", "--no-renames", "-z", "--"]);
	await protectLocalFiles(root, cached + working);
	const before = (await stashes(root)).length;
	if (version && (await readSelection(root)).version !== version) fail("工作区或暂存区已变化，请重新确认", 409);
	await gitOut(["-C", root, "-c", "submodule.recurse=false", "stash", "push", "--include-untracked", ...(message?.trim() ? ["-m", message.trim()] : [])]);
	if ((await stashes(root)).length === before) fail("没有可保存的修改");
}

async function stashApply(root: string, hash: string, head: string, index?: number) {
	const {base, extra: third} = findStash(await stashes(root), hash, index);
	const extra = third ? await gitOut(["-C", root, "ls-tree", "-rz", "--name-only", third]) : "";
	let tree = hash;
	if (head !== base) {
		// A failed stash apply leaves an unmerged index without MERGE_HEAD. Detect this before applying.
		const preview = await gitOut(["-C", root, "merge-tree", "--write-tree", "--no-messages", "--merge-base=" + base, head, hash], {okExit1: true});
		if (!/^[0-9a-f]+$/.test(preview.trim())) fail("恢复会产生冲突，请在原分支或基于原提交的分支上恢复。Stash 记录已保留");
		tree = preview.trim();
	}
	const changes = await gitOut(["-C", root, "diff", "--ignore-submodules=none", "--name-only", "--no-renames", "-z", head, tree, "--"]);
	await protectLocalFiles(root, changes, tree, extra);
	// Address the immutable commit, not the movable stash@{n} position. Keep the original stash.
	await gitOut(["-C", root, "-c", "submodule.recurse=false", "stash", "apply", "--index", hash]);
}

async function cherryPick(root: string, hash: string, head: string) {
	const [, parent, second] = (await gitOut(["-C", root, "rev-list", "--parents", "-n", "1", hash])).trim().split(" ");
	if (second) fail("暂不支持 Cherry-pick 合并提交，请选择普通提交");
	let tree = hash;
	if (parent && parent !== head) {
		// The merged tree includes paths moved by Git's directory rename detection.
		const preview = await gitOut(["-C", root, "merge-tree", "--write-tree", "--merge-base=" + parent, head, hash], {okExit1: true});
		tree = preview.split("\n")[0];
		if (!/^[0-9a-f]+$/.test(tree)) fail("无法预检 Cherry-pick 的文件路径");
	}
	const changes = await gitOut(["-C", root, "diff", "--ignore-submodules=none", "--name-only", "--no-renames", "-z", head, tree, "--"]);
	await protectLocalFiles(root, changes, tree);
	await gitOut(["-C", root, "var", "GIT_COMMITTER_IDENT"]);
	try {
		await gitOut(["-C", root, "-c", "submodule.recurse=false", "cherry-pick", "--no-edit", "--no-rerere-autoupdate", hash]);
	} catch (err) {
		const pick = (await systemBranches(root)).cherryPick;
		if (pick?.commit !== hash) throw err;
		return {status: pick.conflicts.length ? "conflicts" : "paused"};
	}
}

async function run(root: string, action: Action, body: Body) {
	const state = await systemBranches(root);
	if (state.current !== body?.branch || (state.head ?? null) !== body.head) fail("当前分支或提交已变化，请刷新后重试", 409);
	if (action === "stash/drop" || action === "stash/pop") {
		if (!body.hash || typeof body.index !== "number" || !Number.isSafeInteger(body.index) || body.index < 0) fail("请选择有效的 Stash 记录");
		if (action === "stash/drop") return dropStash(root, body.hash, body.index);
	}
	if (!state.current || !state.head) fail("请先检出有提交的本地分支");
	if (action === "stash/push" || action.startsWith("cherry-pick/")) {
		const selection = await readSelection(root);
		if (selection.version !== body.version) fail("暂存区或工作区已变化，请重新确认涉及的文件", 409);
	}
	if (action === "cherry-pick/continue" || action === "cherry-pick/abort") {
		if (!state.cherryPick || state.cherryPick.commit !== body.commit) fail("Cherry-pick 状态已变化，请刷新后重试", 409);
		const dir = (await gitOut(["-C", root, "rev-parse", "--absolute-git-dir"])).replace(/\r?\n$/, "");
		if (state.merge || state.revert || ["sequencer", "rebase-merge", "rebase-apply"].some(name => fs.existsSync(fs.join(dir, name)))) {
			fail("检测到其他操作或多提交序列，请在终端中处理");
		}
		if (action === "cherry-pick/abort") {
			await gitOut(["-C", root, "-c", "submodule.recurse=false", "cherry-pick", "--abort"]);
			return;
		}
		if (state.cherryPick.conflicts.length) fail("请先解决并保存所有冲突");
		if (await hasUnstagedChanges(root)) fail("仍有未暂存的修改，请先处理后再继续");
		if (!await gitOut(["-C", root, "diff", "--cached", "--ignore-submodules=none", "--name-only", "-z"])) fail("结果与当前版本相同，请中止本次 Cherry-pick");
		await gitOut(["-C", root, "-c", "submodule.recurse=false", "cherry-pick", "--continue", "--no-edit"]);
		return;
	}
	await assertNoOperation(root);
	if (await gitOut(["-C", root, "ls-files", "-u", "-z"])) fail("存在未解决的冲突，请先处理");
	if (action.startsWith("branches/")) return branchAction(root, action, body);
	if (action === "stash/push") return stashPush(root, body.message, body.version);
	if (typeof body.hash !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(body.hash)) fail("提交哈希不合法");
	if (await gitOut(["-C", root, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"])) {
		fail("存在未提交的修改，请先提交或保存到 Stash");
	}
	if (action === "stash/apply") return stashApply(root, body.hash, state.head, body.index);
	if (action === "stash/pop") {
		await stashApply(root, body.hash, state.head, body.index);
		try {
			await dropStash(root, body.hash, body.index!);
		} catch {
			return {status: "kept", message: "修改已恢复，但未能确认删除原记录。请核对最新列表，勿重复恢复。"};
		}
		return;
	}
	return cherryPick(root, body.hash, state.head);
}

async function handle(request: RouteRequest, action?: Action, view?: string) {
	try {
		const repo = getGitRepo(request.params.id);
		const dir = await resolveWorktree(repo.path, request.query.worktree);
		const root = (await gitOut(["-C", dir, "rev-parse", "--show-toplevel"])).replace(/\r?\n$/, "");
		if (action) {
			const execute = () => run(root, action, request.body as Body);
			const result = action.startsWith("stash/") ? await withStashLock(root, execute) : await execute();
			return Result.ok(result ?? {status: "ok"});
		}
		if (view) return Result.ok(await stashView(root, view, request.query));
		const {current, head, cherryPick} = await systemBranches(root);
		const selection = request.query.selection === "1" ? await readSelection(root) : undefined;
		const entries = await stashes(root);
		// A failed optional comparison (e.g. Git's output limit) must not block saving.
		let duplicate, duplicateUnavailable = false;
		if (head && selection?.files.length && !cherryPick) {
			try {
				duplicate = await duplicateStash(root, entries, head);
			} catch {
				duplicateUnavailable = true;
			}
		}
		return Result.ok({current, head, cherryPick, selection, branches: await branches(root), duplicate,
			duplicateUnavailable,
			stashes: entries.map(({hash, subject}) => ({hash, subject}))});
	} catch (err) {
		const error = err as Error & {statusCode?: number};
		return Result.error(error.statusCode ?? 500, redactGitText(error.message || "Git 操作失败"));
	}
}

export function registerGitOperations(router: Router) {
	router.get("/repos/:id/operations", request => handle(request));
	for (const view of ["list", "files", "diff"]) router.get("/repos/:id/stash/" + view, request => handle(request, undefined, view));
	for (const action of actions) router.post("/repos/:id/" + action, request => handle(request, action));
}
