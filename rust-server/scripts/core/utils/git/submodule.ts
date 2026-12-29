import fs from "../../../storage/git.js";
import {submoduleBlock, type Submodule} from "../../../../../shared/gitSubmodule.js";
import {gitOut} from "./read.js";
import {redactGitText} from "./redact.js";

function fail(message: string, statusCode = 400) {
	return Object.assign(new Error(message), {statusCode});
}

// The caller checks every path component with fileStat. An uninitialized
// directory would otherwise make git -C silently operate on the parent.
export async function childState(root: string, name: string) {
	// A broken checkout must not hide unrelated files in the parent workspace.
	try { return await inspectChild(root, name); }
	catch { return undefined; }
}

async function inspectChild(root: string, name: string) {
	const path = fs.join(root, name);
	const marker = fs.join(path, ".git");
	if (!fs.existsSync(marker) || fs.lstatSync(marker).isSymbolicLink()) return;
	const [top, parent, gitDir, current] = (await gitOut(["-C", path, "rev-parse", "--show-toplevel",
		"--show-superproject-working-tree", "--absolute-git-dir", "HEAD"])).trimEnd().split(/\r?\n/);
	if (!current || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(current) ||
		fs.realpathSync(top) !== fs.realpathSync(path) || fs.realpathSync(parent) !== fs.realpathSync(root)) return;
	return {path:fs.realpathSync(path), current, gitDir};
}

export async function checkChild(root: string, name: string, link: Submodule) {
	const block = submoduleBlock(link);
	if (block) throw fail(block);
	return checkCleanChild(root, name, link.current);
}

export async function checkCleanChild(root: string, name: string, expected: string | null | undefined, alternate?: string) {
	const child = await childState(root, name);
	if (!child) throw fail("子模块未初始化或目录无效，请先检查子模块");
	if (child.current !== expected && child.current !== alternate) throw fail("子模块版本已变化，请刷新后重试", 409);
	for (const item of ["MERGE_HEAD","CHERRY_PICK_HEAD","REVERT_HEAD","rebase-merge","rebase-apply","sequencer","index.lock"]) {
		if (fs.existsSync(fs.join(child.gitDir,item))) throw fail("子模块正在执行其他 Git 操作，请先完成或中止");
	}
	const dirty = await gitOut(["--no-optional-locks","-C",child.path,"status","--porcelain=v2",
		"--ignore-submodules=none","--untracked-files=normal","-z"]);
	if (dirty) throw fail("子模块内有未提交或未跟踪的文件，请先打开子模块处理");
	return child;
}

export async function submoduleDiff(root: string, name: string, link: Submodule, staged: boolean, preview: boolean) {
	if (!link.head) return submoduleBlock(link);
	const child = await childState(root,name);
	if (!child) return "无法读取子模块工作区，请确认子模块已初始化且目录有效";
	const {path,current} = child;
	const target = staged ? link.index : current;
	const lines: string[] = [];
	async function compare(label: string, hash: string) {
		if (hash === link.head) return label + "与父仓库指定版本一致";
		const counts = await gitOut(["-C",path,"rev-list","--left-right","--count",link.head+"..."+hash]);
		const [behind,ahead] = counts.trim().split(/\s+/).map(Number);
		const changes = [];
		if (ahead) changes.push("领先 " + ahead + " 个提交");
		if (behind) changes.push("落后 " + behind + " 个提交");
		return label + "相对父仓库指定版本，" + changes.join("，");
	}
	let historyAvailable = true;
	try {
		lines.push(await compare("当前子模块", current));
		if (staged && current !== link.index) lines.push(await compare("已暂存版本", link.index));
	} catch {
		historyAvailable = false;
		lines.push("本地提交历史不完整，无法比较版本");
	}
	lines.push("父仓库指定版本  "+link.head, "当前子模块版本  "+current);
	if (link.index !== link.head) lines.push("已暂存版本      "+link.index);
	if (link.modified) lines.push("子模块内有已跟踪文件的修改");
	if (link.untracked) lines.push("子模块内有未跟踪文件");
	if (historyAvailable && target !== link.head) {
		try {
			const log = await gitOut(["-C",path,"log","--no-color","--no-show-signature","--left-right",
				"--max-count=101","--format=%m %h %s",link.head+"..."+target,"--"]);
			const entries = redactGitText(log.trimEnd()).split("\n");
			const label = staged ? "已暂存版本" : "当前版本";
			for (const [mark,title] of [["<","父仓库指定版本独有的提交"],[">",label+"独有的提交"]]) {
				const group = entries.slice(0,100).filter(row => row.startsWith(mark+" "));
				if (group.length) lines.push("",title,...group.map(row => row.slice(2)));
			}
			if (entries.length>100) lines.push("仅显示最近 100 条提交");
		} catch { lines.push("本地无法读取完整的提交历史，请检查子模块对象是否齐全。"); }
	}
	const text = lines.join("\n");
	return preview ? {text, fingerprint:current, submodulePath:path} : text;
}

// Prepare the parent's replacement index before moving the child. Never use
// --force, reset --hard or recursive checkout, even for a clean status.
export async function restoreSubmodules(root: string, gitDir: string, links: Map<string, Submodule>, recheck: () => Promise<unknown>) {
	const staged = [...links].filter(([,link]) => link.index !== link.head).map(([name]) => name);
	const index = fs.join(gitDir,"index");
	const lock = index+".lock";
	const dir = fs.mkdtempSync();
	const next = fs.join(dir,"next");
	let locked = false;
	try {
		fs.writeFileSync(next,fs.readFileSync(index));
		for (const name of staged) {
			await gitOut(["--literal-pathspecs","-C",root,"restore","--source=HEAD","--staged","--",name],{indexFile:next});
		}
		try { fs.writeFileSync(lock,fs.readFileSync(next)); }
		catch { throw fail("无法锁定父仓库暂存区，请稍后重试",409); }
		locked = true;
		await recheck();
		for (const [name,link] of links) {
			const child = await checkChild(root,name,link);
			if (child.current !== link.head) {
				await gitOut(["-C",child.path,"checkout","--detach","--no-recurse-submodules","--no-overwrite-ignore",link.head,"--"]);
			}
		}
		if (staged.length) {
			fs.renameSync(lock,index);
			locked = false;
		}
	} finally {
		if (locked) fs.rmSync(lock);
		fs.rmSync(next+".lock");
		fs.rmSync(next);
		fs.rmSync(dir,{recursive:true,force:true});
	}
}
