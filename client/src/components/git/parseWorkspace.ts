import {parseSubmodule} from "../../../../shared/gitSubmodule.ts";
import type {WorkspaceFile} from "../../http/git";

// Match only metadata. Everything after the final separator belongs to the path.
const tracked = /^[12] ([.MTADRC]{2}) (?:N\.\.\.|S[.C][.M][.U]) (?:[0-7]{6} ){3}(?:[a-f0-9]{40}(?:[a-f0-9]{24})? ){2}/;
const unmerged = /^u (DD|AU|UD|UA|DU|AA|UU) (?:N\.\.\.|S[.C][.M][.U]) (?:[0-7]{6} ){4}(?:[a-f0-9]{40}(?:[a-f0-9]{24})? ){3}/;
const score = /^([RC])(?:100|[0-9]{1,2}) /;

function invalid(): never {
	throw new Error("Git 工作区状态不完整或格式异常，请刷新后重试");
}

export function parseWorkspace(raw: string) {
	if (typeof raw !== "string" || !raw.endsWith("\0")) invalid();
	if (raw.includes("\uFFFD")) throw new Error("文件路径编码无法安全识别");
	let offset = 0;
	function next() {
		const end = raw.indexOf("\0", offset);
		if (end <= offset) invalid();
		const record = raw.slice(offset, end);
		offset = end + 1;
		return record;
	}

	const changes = new Map<string, WorkspaceFile>();
	let branch: string | null | undefined;
	let head: string | undefined;
	let conflicts = false;
	let untrackedCount = 0;
	while (offset < raw.length) {
		const record = next();
		if (record.startsWith("# ")) {
			if (record.startsWith("# branch.oid ")) {
				const oid = record.slice(13);
				if (head !== undefined || !/^(?:\(initial\)|[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) invalid();
				head = oid === "(initial)" ? "" : oid;
			} else if (record.startsWith("# branch.head ")) {
				const name = record.slice(14);
				if (branch !== undefined || !name) invalid();
				branch = name === "(detached)" ? null : name;
			}
			continue;
		}
		if (record.startsWith("? ")) {
			const path = record.slice(2);
			const prior = changes.get(path);
			// A staged deletion and its untracked replacement share one row.
			if (!path || (prior && (prior.status !== "D" || !prior.staged))) invalid();
			changes.set(path, {path, status: prior ? "M" : "A", staged: !!prior, unstaged: true});
			untrackedCount++;
			continue;
		}
		const kind = record[0];
		const prefix = (kind === "u" ? unmerged : tracked).exec(record);
		if (!prefix) invalid();
		const xy = prefix[1];
		if (xy === ".." || /[RC]/.test(xy) !== (kind === "2")) invalid();
		let path = record.slice(prefix[0].length);
		let source: string | undefined;
		if (kind === "2") {
			const match = score.exec(path);
			if (!match || !xy.includes(match[1])) invalid();
			path = path.slice(match[0].length);
			source = next();
		}
		if (!path || changes.has(path)) invalid();
		if (kind === "u") conflicts = true;
		const status = xy.includes("R") ? "R" : /[AC]/.test(xy) ? "A" : xy.includes("D") ? "D" : "M";
		const file: WorkspaceFile = {path, status, staged: xy[0] !== ".", unstaged: xy[1] !== "."};
		if (prefix[0].includes(" 160000 ") || prefix[0][5] === "S") {
			file.submodule = parseSubmodule(prefix[0].split(" "));
		}
		if (status === "R") file.oldPath = source;
		changes.set(path, file);
	}
	if (branch === undefined || head === undefined) invalid();
	return {files: [...changes.values()], branch, head, untrackedCount, conflicts};
}
