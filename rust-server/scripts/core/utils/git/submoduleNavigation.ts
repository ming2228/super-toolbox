import type {SubmoduleNavigation} from "../../../../../shared/gitSubmodule.js";
import fs from "../../../storage/git.js";
import {resolveWorktreeRoot} from "./paths.js";
import {gitOut, resolveWorktree} from "./read.js";
import {fileStat} from "./selection.js";
import {checkChild, childState} from "./submodule.js";

function stale() {
	return Object.assign(new Error("子模块或父仓库指定版本已变化，请刷新后重试"), {statusCode:409});
}

async function verifiedRoot(repo: string, worktree?: string) {
	const root = await resolveWorktree(repo, worktree);
	if (await resolveWorktreeRoot(root) !== root) throw stale();
	return root;
}

async function parentOf(root: string) {
	const top = (await gitOut(["-C",root,"rev-parse","--show-superproject-working-tree"])).replace(/\r?\n$/, "");
	if (!top) return;
	const parent = fs.realpathSync(top);
	const name = fs.relative(parent,root).split(fs.sep).join("/");
	if (!fileStat(parent,name)?.isDirectory()) return;
	// Only follow an unconflicted gitlink. The checked-in version may differ from the staged one.
	const args = ["--literal-pathspecs","-C",parent];
	const index = await gitOut([...args,"ls-files","--stage","-z","--",name]);
	if (!/^160000 [a-f0-9]+ 0\t/.test(index)) return;
	const tree = await gitOut([...args,"ls-tree","-z","HEAD","--",name], {emptyRepoOk:true});
	const target = /^160000 commit ([a-f0-9]+)\t/.exec(tree)?.[1];
	return {root:parent,name,target};
}

export async function submoduleNavigation(repo: string, worktree?: string): Promise<SubmoduleNavigation> {
	const root = await verifiedRoot(repo,worktree);
	const result: SubmoduleNavigation = {parent:await parentOf(root), children:[]};
	if (!fs.existsSync(fs.join(root,".gitmodules"))) return result;
	const entries = await gitOut(["-C",root,"ls-files","--stage","-z"]);
	for (const entry of entries.split("\0")) {
		if (!/^160000 [a-f0-9]+ 0\t/.test(entry)) continue;
		const name = entry.slice(entry.indexOf("\t")+1);
		let path: string | undefined;
		try {
			if (fileStat(root,name)?.isDirectory()) path = (await childState(root,name))?.path;
		} catch { /* Keep inaccessible modules visible but disabled. */ }
		result.children.push({name,root:path});
	}
	return result;
}

export async function checkoutParentVersion(repo: string, worktree: string | undefined,
	guard?: {target?: string; head?: string; branch?: string | null}) {
	const root = await verifiedRoot(repo,worktree);
	const parent = await parentOf(root);
	if (!parent?.target || parent.target !== guard?.target || !guard.head) throw stale();
	const child = await checkChild(parent.root,parent.name,{
		head:parent.target,index:parent.target,current:guard.head,modified:false,untracked:false
	});
	const branch = (await gitOut(["-C",root,"branch","--show-current"])).trim() || null;
	if (child.path !== root || branch !== guard.branch || (await parentOf(root))?.target !== parent.target) throw stale();
	// Only detach the child. Preserve the parent's index, including any staged gitlink.
	await gitOut(["-C",root,"checkout","--detach","--no-recurse-submodules","--no-overwrite-ignore",parent.target,"--"]);
}
