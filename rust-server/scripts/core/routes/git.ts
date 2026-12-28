import {checkoutParentVersion, submoduleNavigation} from "../utils/git/submoduleNavigation.js";
import {switchBranch, type SwitchInput} from "../utils/git/switch.js";
import {registerGitOperations} from "../utils/git/operations.js";
import {registerGitRemote, remoteName} from "../utils/git/remote.js";
import {browseSelection, prepareSelection, commitSelection, discardFiles, readRevision, readSelection, readSelectionDiff} from "../utils/git/selection.js";
import type {Router} from "../router.js";
import {Result} from "../entity/Result.js";
import fs, {revealWorktree} from "../../storage/git.js";
import {resolveWorktreeRoot} from "../utils/git/paths.js";
import {readConflict, resolveConflict, type ConflictResolution} from "../utils/git/conflicts.js";
import {
	createGitRepo,
	deleteGitRepo,
	getGitRepo,
	listGitRepos,
	relocateGitRepo,
	rememberRemotes,
	renameGitRepo
} from "../utils/git/repoStore.js";
import {
	gitOut,
	resolveWorktree,
	readBranches,
	readCommitFiles,
	readFileDiff,
	readLog,
	readOverview,
	compareCommits,
	readWorkingDiff,
	readWorkingFiles,
	mergeBranch,
	type RemoteMergeSource,
	abortMerge,
	readCommitPatch,
	revertCommit,
	continueRevert,
	abortRevert,
	type RevertGuard,
	resetBranch,
	type ResetMode
} from "../utils/git/read.js";

function handleError(err: unknown) {
	const e = err as Error & {statusCode?: number};
	if (e.statusCode === 404) return Result.error(404, e.message);
	if (e.statusCode === 400) return Result.error(400, e.message);
	if (e.statusCode === 413) return Result.error(413, e.message);
	if (e.statusCode === 409) return Result.error(409, e.message);
	return Result.errorMsg(e.message || "操作失败");
}

function workspaceError(path: string, err: unknown) {
	const detail = (err as Error).message;
	let code: string | undefined;
	try {
		if (!fs.statSync(path).isDirectory()) code = "ENOTDIR";
	} catch (e) {
		code = (e as {code?: string}).code;
	}
	if (code === "ENOENT" || code === "ENOTDIR") {
		return Result.error(404, detail || "登记的仓库目录不存在", {reason: "GIT_REPO_MISSING"});
	}
	if (code === "EACCES" || code === "EPERM" || /permission denied|access is denied|operation not permitted|dubious ownership|safe\.directory|没有权限/i.test((err as Error).message)) {
		return Result.error(403, detail || "服务端无法访问仓库，请检查目录权限和 Git 信任设置", {reason: "GIT_REPO_PERMISSION"});
	}
	return handleError(err);
}

function fail(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

function assertCommitHash(hash: string): void {
	if (!/^[0-9a-f]{7,64}$/i.test(hash)) throw fail(400, "提交哈希不合法");
}

export async function gitRoutes(router: Router) {
	registerGitOperations(router);
	registerGitRemote(router);

	router.get("/repos/:id/submodules", async ({params, query}) => {
		try {
			return Result.ok(await submoduleNavigation(getGitRepo(params.id).path, query.worktree));
		} catch (err) {return handleError(err);}
	});

	router.post("/repos/:id/submodules/checkout", async ({params, query, body}) => {
		try {
			await checkoutParentVersion(getGitRepo(params.id).path, query.worktree, body as Parameters<typeof checkoutParentVersion>[2]);
			return Result.ok(null);
		} catch (err) {return handleError(err);}
	});

	router.post("/repos/:id/reveal", async ({localRoot, params, query}) => {
		if (localRoot !== true) return Result.error(403, "仅限本机 root 打开仓库目录");
		try {
			const repo = getGitRepo(params.id);
			if (await resolveWorktreeRoot(repo.path) !== repo.path) throw fail(400, "登记的仓库目录已变化");
			const target = query.worktree ?? repo.path;
			if (target === repo.path) {
				revealWorktree(repo.path);
			} else {
				// Only probe paths reported by Git. A shared git-common-dir alone also admits subdirectories.
				const list = await gitOut(["-C", repo.path, "worktree", "list", "--porcelain", "-z"]);
				const listed = list.split("\0\0").some(record => {
					const [path, ...flags] = record.split("\0");
					return path === "worktree " + target && !flags.some(f => f === "bare" || f.startsWith("prunable"));
				});
				if (!listed) throw fail(400, "请选择该仓库的有效工作树");
				const dir = await resolveWorktree(repo.path, target);
				const root = await resolveWorktreeRoot(dir);
				if (fs.realpathSync(dir) !== root) throw fail(400, "工作树目录已变化");
				revealWorktree(root);
			}
			return Result.ok();
		} catch (e) {return handleError(e);}
	});

	router.get("/repos/:id/revision", async ({params, query}) => {
		let path: string | undefined;
		try {
			path = getGitRepo(params.id).path;
			return Result.ok(await readRevision(path, query.worktree, query.large === "1"));
		} catch (e) {return path ? workspaceError(path, e) : handleError(e);}
	});
	router.get("/repos/:id/selection", async ({params, query}) => {
		try {return Result.ok(await (query.browse === "1" ? browseSelection : readSelection)(getGitRepo(params.id).path, query.worktree));}
		catch (e) {return handleError(e);}
	});
	router.post("/repos/:id/selection/prepare", async ({params, query, body}) => {
		try {return Result.ok(await prepareSelection(getGitRepo(params.id).path, body as Parameters<typeof prepareSelection>[1], query.worktree));}
		catch (e) {return handleError(e);}
	});
	router.get("/repos/:id/selection/diff", async ({params, query}) => {
		try {
			if (!query.path) throw fail(400, "请选择文件");
			const diff = await readSelectionDiff(getGitRepo(params.id).path, query.path, query.stagedOnly === "1", query.worktree, query.oldPath, query.preview === "1");
			return Result.ok(diff).setResult(diff);
		} catch (e) {return handleError(e);}
	});
	router.post("/repos/:id/discard", async ({params, query, body}) => {
		try {
			const input = body as {path?: string; paths?: string[]; version: string};
			if (!input?.version || (input.path !== undefined && input.paths !== undefined)) throw fail(400, "请指定文件和工作区版本");
			const paths = input.paths === undefined ? [input.path ?? ""] : input.paths;
			await discardFiles(getGitRepo(params.id).path, {paths, version:input.version}, query.worktree);
			return Result.ok();
		} catch (e) {return handleError(e);}
	});
	router.get("/repos/:id/compare", async ({params, query}) => {
		try {
			const value = await compareCommits(getGitRepo(params.id).path, query.from ?? "", query.to ?? "", query.path, query.worktree);
			return Result.ok(value).setResult(value);
		} catch (e) {return handleError(e);}
	});
	router.get("/repos", async () => {
		try {
			return Result.ok(listGitRepos());
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/repos", async (request) => {
		try {
			const body = request.body as {path: string; name?: string};
			if (typeof body?.path !== "string") throw fail(400, "path 必填");
			return Result.ok(await createGitRepo(body));
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/repos/:id/relocate", async ({params, body}) => {
		try {
			return Result.ok(await relocateGitRepo(params.id, body as Parameters<typeof relocateGitRepo>[1]));
		} catch (e) {return handleError(e);}
	});

	router.post("/repos/:id/rename", async (request) => {
		try {
			const {id} = request.params as {id: string};
			const {name} = request.body as {name: string};
			if (typeof name !== "string") throw fail(400, "name 必填");
			return Result.ok(renameGitRepo(id, name));
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/repos/:id/delete", async (request) => {
		try {
			const {id} = request.params as {id: string};
			deleteGitRepo(id);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	router.get("/repos/:id/branches", async (request) => {
		try {
			const {id} = request.params as {id: string};
			const {worktree} = request.query as {worktree?: string};
			const repo = getGitRepo(id);
			return Result.ok(await readBranches(repo.path, worktree));
		} catch (e) {
			return handleError(e);
		}
	});

	router.get("/repos/:id/changes", async (request) => {
		try {
			const {id} = request.params as {id: string};
			const {worktree} = request.query as {worktree?: string};
			const repo = getGitRepo(id);
			return Result.ok(await readWorkingFiles(repo.path, worktree));
		} catch (e) {
			return handleError(e);
		}
	});

	router.get("/repos/:id/changes/diff", async (request) => {
		try {
			const {id} = request.params as {id: string};
			const {worktree, path: filePath} = request.query as {worktree?: string; path?: string};
			if (typeof filePath !== "string" || !filePath) throw fail(400, "path 必填");
			const repo = getGitRepo(id);
			const diff = await readWorkingDiff(repo.path, filePath, worktree);
			return Result.ok(diff).setResult(diff);
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/repos/:id/commit", async (request) => {
		try {
			const {id} = request.params as {id: string};
			const {worktree} = request.query as {worktree?: string};
			const {title, description, version, paths, stagedOnly} = (request.body ?? {}) as Parameters<typeof commitSelection>[1];
			if (!version || !Array.isArray(paths) || typeof stagedOnly !== "boolean") throw fail(400, "请刷新工作区并勾选提交范围");
			if (typeof title !== "string") throw fail(400, "标题必填");
			if (description !== undefined && typeof description !== "string") throw fail(400, "描述不合法");
			const repo = getGitRepo(id);
			return Result.ok(await commitSelection(repo.path, {title, description: description ?? "", version, paths, stagedOnly}, worktree));
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/repos/:id/switch", async (request) => {
		try {
			const {id} = request.params as {id: string};
			const {worktree} = request.query as {worktree?: string};
			return Result.ok(await switchBranch(getGitRepo(id).path, request.body as SwitchInput, worktree));
		} catch (e) {
			return handleError(e);
		}
	});

	router.post("/repos/:id/merge", async (request) => {
		try {
			const {id} = request.params as {id: string};
			const {worktree} = request.query as {worktree?: string};
			const body = request.body as {
				branch?: string; targetBranch?: string; confirmUnrelated?: string; remoteSource?: RemoteMergeSource
			} | undefined;
			if (typeof body?.branch !== "string" || typeof body.targetBranch !== "string") {
				throw fail(400, "请选择要合并的分支和当前目标分支");
			}
			const {remoteSource} = body;
			if (remoteSource !== undefined && (typeof remoteSource?.remote !== "string" || !remoteName.test(remoteSource.remote) ||
				typeof remoteSource.hash !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(remoteSource.hash) || body.branch === "HEAD")) {
				throw fail(400, "远端分支无效");
			}
			const repo = getGitRepo(id);
			return Result.ok(await mergeBranch(repo.path, body.branch, body.targetBranch, worktree, body.confirmUnrelated, remoteSource));
		} catch (e) {
			return handleError(e);
		}
	});

	router.get("/repos/:id/conflict", async (request) => {
		try {
			const {id} = request.params as {id: string};
			const {path, worktree} = request.query as {path?: string; worktree?: string};
			if (typeof path !== "string") throw fail(400, "文件路径必填");
			return Result.ok(await readConflict(getGitRepo(id).path, path, worktree));
		} catch (e) {return handleError(e);}
	});

	router.post("/repos/:id/conflict/resolve", async (request) => {
		try {
			const {id} = request.params as {id: string};
			const {worktree} = request.query as {worktree?: string};
			return Result.ok(await resolveConflict(getGitRepo(id).path, request.body as ConflictResolution, worktree));
		} catch (e) {return handleError(e);}
	});

	router.post("/repos/:id/merge/abort", async (request) => {
		try {
			const {id} = request.params as {id: string};
			const {worktree} = request.query as {worktree?: string};
			const body = request.body as {targetBranch?: string} | undefined;
			if (typeof body?.targetBranch !== "string") throw fail(400, "当前目标分支必填");
			const repo = getGitRepo(id);
			return Result.ok(await abortMerge(repo.path, body.targetBranch, worktree));
		} catch (e) {
			return handleError(e);
		}
	});

	router.get("/repos/:id/overview", async ({params}) => {
		let path: string | undefined;
		try {
			const repo = getGitRepo(params.id);
			path = repo.path;
			const overview = await readOverview(path);
			await rememberRemotes(repo);
			return Result.ok(overview);
		} catch (e) {return path ? workspaceError(path, e) : handleError(e);}
	});

	router.get("/repos/:id/log", async (request) => {
		try {
			const {id} = request.params as {id: string};
			const {worktree, all, skip} = request.query as {
				worktree?: string;
				all?: string;
				skip?: string;
			};
			const repo = getGitRepo(id);
			return Result.ok(await readLog(repo.path, {
				worktreePath: worktree,
				all: all === "1",
				search: request.query.search, author: request.query.author === "1",
				skipPushState: request.query.skipPushState === "1",
				skip: skip === undefined ? 0 : Number(skip)
			}));
		} catch (e) {
			return handleError(e);
		}
	});

	router.get("/repos/:id/commits/:hash/files", async (request) => {
		try {
			const {id, hash} = request.params as {id: string; hash: string};
			assertCommitHash(hash);
			const {worktree} = request.query as {worktree?: string};
			const repo = getGitRepo(id);
			return Result.ok(await readCommitFiles(repo.path, hash, worktree));
		} catch (e) {
			return handleError(e);
		}
	});

	router.get("/repos/:id/commits/:hash/patch", async (request) => {
		try {
			const {id, hash} = request.params as {id: string; hash: string};
			const {worktree} = request.query as {worktree?: string};
			const patch = await readCommitPatch(getGitRepo(id).path, hash, worktree);
			return Result.ok(patch);
		} catch (e) {return handleError(e);}
	});

	router.post("/repos/:id/revert", async (request) => {
		try {
			const {id} = request.params as {id: string};
			const {worktree} = request.query as {worktree?: string};
			const body = request.body as (RevertGuard & {hash?: string}) | undefined;
			if (typeof body?.hash !== "string") throw fail(400, "提交哈希必填");
			return Result.ok(await revertCommit(getGitRepo(id).path, body.hash, body, worktree));
		} catch (e) {return handleError(e);}
	});

	router.post("/repos/:id/reset", async (request) => {
		try {
			const {id} = request.params as {id: string};
			const {worktree} = request.query as {worktree?: string};
			const body = request.body as (RevertGuard & {hash?: string; mode?: ResetMode; discardChanges?: boolean}) | undefined;
			if (typeof body?.hash !== "string" || typeof body.mode !== "string") throw fail(400, "目标提交和重置模式必填");
			return Result.ok(await resetBranch(getGitRepo(id).path, body.hash, body.mode, body, body.discardChanges, worktree));
		} catch (e) {return handleError(e);}
	});

	for (const [action, run] of [["continue", continueRevert], ["abort", abortRevert]] as const) {
		router.post(`/repos/:id/revert/${action}`, async (request) => {
			try {
				const {id} = request.params as {id: string};
				const {worktree} = request.query as {worktree?: string};
				return Result.ok(await run(getGitRepo(id).path, request.body as RevertGuard, worktree));
			} catch (e) {return handleError(e);}
		});
	}

	router.get("/repos/:id/commits/:hash/diff", async (request) => {
		try {
			const {id, hash} = request.params as {id: string; hash: string};
			assertCommitHash(hash);
			const {worktree, path} = request.query as {worktree?: string; path?: string};
			if (typeof path !== "string" || !path) throw fail(400, "path 必填");
			const repo = getGitRepo(id);
			const diff = await readFileDiff(repo.path, hash, path, worktree);
			return Result.ok(diff).setResult(diff);
		} catch (e) {
			return handleError(e);
		}
	});
}
