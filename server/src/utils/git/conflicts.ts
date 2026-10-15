import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {createHash, randomUUID} from "node:crypto";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {assertRepoFilePath} from "./paths.js";
import {readBranches, resolveWorktree} from "./read.js";
import {redactGitText} from "./redact.js";

const exec = promisify(execFile);
const TEXT_LIMIT = 1024 * 1024;
type Stage = {mode: string; oid: string; data: Buffer};
export type ConflictSide = {text: string | null; mode: string; size: number};
export type GitConflict = {
	path: string; version: string; working: string | null; markerSize: number; baseMerge?: string | null;
	base: ConflictSide | null; ours: ConflictSide | null; theirs: ConflictSide | null;
};
export type ConflictResolution = {path: string; version: string; choice: "manual" | "ours" | "theirs"; content?: string};
function fail(code: number, message: string) {return Object.assign(new Error(message), {statusCode: code});}

async function git(worktree: string, ...args: string[]): Promise<Buffer> {
	try {
		return (await exec("git", ["--literal-pathspecs", "-C", worktree, ...args], {encoding: "buffer", maxBuffer: 40 * 1024 * 1024, timeout: 20000})).stdout;
	} catch (err) {
		throw fail(400, redactGitText(String((err as {stderr?: Buffer}).stderr || (err as Error).message)));
	}
}

function text(data: Buffer): string | null {
	if (data.length > TEXT_LIMIT || data.includes(0)) return null;
	try {return new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(data);} catch {return null;}
}

function safePath(worktree: string, name: string) {
	assertRepoFilePath(name);
	const abs = path.resolve(worktree, name);
	const relative = path.relative(worktree, abs);
	if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw fail(400, "路径不合法");
	let ancestor = worktree;
	for (const part of path.relative(worktree, path.dirname(abs)).split(path.sep).filter(Boolean)) {
		ancestor = path.join(ancestor, part);
		try {
			const stat = fs.lstatSync(ancestor);
			if (stat.isSymbolicLink() || !stat.isDirectory()) throw fail(400, "路径包含符号链接目录或非目录，禁止访问");
		} catch (err) {if ((err as NodeJS.ErrnoException).code === "ENOENT") break; throw err;}
	}
	let parent = path.dirname(abs);
	while (!fs.existsSync(parent)) parent = path.dirname(parent);
	const realRelative = path.relative(fs.realpathSync(worktree), fs.realpathSync(parent));
	if (realRelative === ".." || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) throw fail(400, "路径不合法");
	return abs;
}

async function snapshot(repoPath: string, name: string, worktreePath?: string) {
	const worktree = await resolveWorktree(repoPath, worktreePath);
	const abs = safePath(worktree, name);
	const state = await readBranches(repoPath, worktreePath);
	if (!state.merge && !state.revert) throw fail(409, "当前没有进行中的合并或撤销，请刷新");
	const index = await git(worktree, "ls-files", "--unmerged", "-z", "--", name);
	const stages = new Map<number, Stage>();
	for (const record of index.toString("utf8").split("\0").filter(Boolean)) {
		const match = /^(\d+) ([0-9a-f]+) ([123])\t([\s\S]+)$/.exec(record);
		if (!match || match[4] !== name) continue;
		if (match[1] === "160000") throw fail(400, "暂不支持在工具内处理子模块冲突");
		stages.set(Number(match[3]), {mode: match[1], oid: match[2], data: await git(worktree, "cat-file", "blob", match[2])});
	}
	if (!stages.size) throw fail(409, "文件已不在冲突列表中，请刷新");
	let working: Buffer = Buffer.alloc(0);
	let kind = "missing";
	try {
		const stat = fs.lstatSync(abs);
		kind = stat.isSymbolicLink() ? "symlink" : "file";
		if (stat.isSymbolicLink()) working = Buffer.from(fs.readlinkSync(abs));
		else if (stat.isFile() && stat.size <= 40 * 1024 * 1024) working = fs.readFileSync(abs);
		else throw fail(400, "文件过大或不是普通文件，无法处理");
	} catch (err) {if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;}
	const identity = await git(worktree, "rev-parse", "HEAD", state.revert ? "REVERT_HEAD" : "MERGE_HEAD");
	const attributes = await git(worktree, "check-attr", "-z", "conflict-marker-size", "--", name);
	const configuredSize = Number(attributes.toString("utf8").split("\0")[2]);
	const markerSize = Number.isSafeInteger(configuredSize) && configuredSize > 0 ? configuredSize : 7;
	const version = createHash("sha256").update(identity).update(index).update(attributes).update(kind).update(working).digest("hex");
	const side = (stage: number): ConflictSide | null => {
		const value = stages.get(stage);
		return value ? {text: text(value.data), mode: value.mode, size: value.data.length} : null;
	};
	const value: GitConflict = {path: name, version, markerSize, working: text(working), base: side(1), ours: side(2), theirs: side(3)};
	return {value, stages, worktree, abs};
}

export async function readConflict(repoPath: string, name: string, worktreePath?: string): Promise<GitConflict> {
	const {value, stages} = await snapshot(repoPath, name, worktreePath);
	value.baseMerge = null;
	if ([...stages.values()].some((stage) => text(stage.data) === null || stage.mode === "120000")) return value;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "node-tools-merge-preview-"));
	try {
		for (const [stage, file] of [[2, "ours"], [1, "base"], [3, "theirs"]] as const) {
			fs.writeFileSync(path.join(dir, file), stages.get(stage)?.data ?? Buffer.alloc(0));
		}
		try {
			value.baseMerge = (await exec("git", ["merge-file", "--diff3", "-p", `--marker-size=${value.markerSize}`, "--", path.join(dir, "ours"), path.join(dir, "base"), path.join(dir, "theirs")], {encoding: "utf8", timeout: 20000, maxBuffer: 40 * 1024 * 1024})).stdout;
		} catch (err) {
			const result = err as {code?: number; stdout?: string};
			if (typeof result.code === "number" && result.code > 0 && result.code <= 127) value.baseMerge = result.stdout ?? null;
		}
	} finally {fs.rmSync(dir, {recursive: true, force: true});}
	return value;
}

export async function resolveConflict(repoPath: string, input: ConflictResolution, worktreePath?: string) {
	if (!input || typeof input.path !== "string" || typeof input.version !== "string") throw fail(400, "缺少文件路径或版本");
	if (!["manual", "ours", "theirs"].includes(input.choice)) throw fail(400, "解决方式不合法");
	const current = await snapshot(repoPath, input.path, worktreePath);
	if (input.version !== current.value.version) throw fail(409, "文件或合并状态已变化，请重新加载后处理，当前草稿尚未保存");
	let chosen: Stage | undefined;
	if (input.choice === "manual") {
		if (typeof input.content !== "string" || Buffer.byteLength(input.content) > TEXT_LIMIT || input.content.includes("\0")) throw fail(400, "编辑结果必须是不超过 1MB 的文本");
		const marker = /^(<+|>+|\|+)(?:[ \t]|$)/gm;
		if ([...input.content.matchAll(marker)].some((match) => match[1].length >= current.value.markerSize)) throw fail(400, "仍有冲突标记，请处理完后再保存");
		const mode = current.stages.get(2)?.mode ?? current.stages.get(3)?.mode ?? "100644";
		if (mode === "120000") throw fail(400, "符号链接冲突请选择一侧版本");
		chosen = {data: Buffer.from(input.content), mode, oid: ""};
	} else chosen = current.stages.get(input.choice === "ours" ? 2 : 3);
	if (!chosen) {
		fs.rmSync(current.abs, {force: true});
	} else {
		fs.mkdirSync(path.dirname(current.abs), {recursive: true});
		const temp = path.join(path.dirname(current.abs), `.git-resolution-${randomUUID()}`);
		try {
			if (chosen.mode === "120000") fs.symlinkSync(chosen.data.toString("utf8"), temp);
			else fs.writeFileSync(temp, chosen.data, {flag: "wx", mode: chosen.mode === "100755" ? 0o755 : 0o644});
			fs.renameSync(temp, current.abs);
		} finally {fs.rmSync(temp, {force: true});}
	}
	await git(current.worktree, "add", "--", input.path);
	return readBranches(repoPath, worktreePath);
}
