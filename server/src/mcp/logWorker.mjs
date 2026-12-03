import {constants} from "node:fs";
import {open, readdir, realpath, stat} from "node:fs/promises";
import {isAbsolute, join, relative, resolve, sep} from "node:path";
import {parentPort, workerData} from "node:worker_threads";

const MAX_LINE_BYTES = 1024 * 1024;
const MAX_DIRECTORIES = 2000;
const MAX_FILES = 10_000;
const isLog = (name) => /\.(txt|log)$/i.test(name);
const asRelative = (root, path) => relative(root, path).split(sep).join("/");

function isWithin(root, path) {
	const key = relative(root, path);
	return key !== ".." && !key.startsWith(`..${sep}`) && !isAbsolute(key);
}

async function resolveScope(root, path) {
	if (await realpath(root).catch(() => null) !== root) throw new Error("授权目录已变更或不可读");
	if (isAbsolute(path) || path.split(/[\\/]/).includes("..")) throw new Error("请使用授权目录内的相对路径");
	const candidate = resolve(root, path);
	if (!isWithin(root, candidate)) throw new Error("路径超出授权日志目录");
	const resolved = await realpath(candidate).catch(() => null);
	if (!resolved || !isWithin(root, resolved)) throw new Error("路径不存在或超出授权日志目录");
	return resolved;
}

async function* logFiles(scope) {
	const info = await stat(scope);
	if (info.isFile()) {
		if (!isLog(scope)) throw new Error("仅支持 .txt 和 .log 文件");
		yield scope;
		return;
	}
	if (!info.isDirectory()) throw new Error("请选择日志文件或目录");
	const directories = [scope];
	let visited = 0;
	let count = 0;
	while (directories.length) {
		if (++visited > MAX_DIRECTORIES) throw new Error("日志目录过多，请缩小搜索范围");
		const dir = directories.pop();
		const entries = await readdir(dir, {withFileTypes: true});
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			const child = join(dir, entry.name);
			if (entry.isDirectory() && entry.name !== ".cache") directories.push(child);
			if (entry.isFile() && isLog(entry.name)) {
				if (++count > MAX_FILES) throw new Error("日志文件过多，请缩小搜索范围");
				yield child;
			}
		}
	}
}

async function* logLines(root, file) {
	if (await realpath(file).catch(() => null) !== file || !isWithin(root, file)) {
		throw new Error("日志路径已变更或超出授权目录");
	}
	const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		if (!(await handle.stat()).isFile()) throw new Error("只能读取普通日志文件");
		const stream = handle.createReadStream({autoClose: false, highWaterMark: 128 * 1024});
		let pieces = [];
		let bytes = 0;
		let line = 0;

		const append = (buffer, from, to) => {
			const keep = Math.min(to - from, Math.max(0, MAX_LINE_BYTES - bytes));
			if (keep) pieces.push(buffer.subarray(from, from + keep));
			bytes += to - from;
		};
		const finishLine = () => {
			line += 1;
			const data = pieces.length === 1 ? pieces[0] : Buffer.concat(pieces);
			let text = data.toString("utf8").replace(/\r$/, "");
			if (line === 1) text = text.replace(/^\uFEFF/, "");
			const item = {line, text, lineTruncated: bytes > MAX_LINE_BYTES};
			pieces = [];
			bytes = 0;
			return item;
		};

		for await (const buffer of stream) {
			let from = 0;
			for (let to = buffer.indexOf(10, from); to !== -1; to = buffer.indexOf(10, from)) {
				append(buffer, from, to);
				yield finishLine();
				from = to + 1;
			}
			append(buffer, from, buffer.length);
		}
		if (bytes) yield finishLine();
	} finally {
		await handle.close();
	}
}

function snippet(text, index = 0, width = 600) {
	const from = Math.max(0, index - 100);
	const to = from + width;
	return (from ? "…" : "") + text.slice(from, to) + (to < text.length ? "…" : "");
}

async function search(root, scope, {query, regex, caseSensitive, limit}) {
	const source = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const pattern = new RegExp(source, caseSensitive ? "" : "i");
	const matches = [];
	let scannedLines = 0;
	let longLines = 0;
	for await (const file of logFiles(scope)) {
		for await (const line of logLines(root, file)) {
			scannedLines += 1;
			if (line.lineTruncated) longLines += 1;
			const match = pattern.exec(line.text);
			if (!match) continue;
			if (matches.length === limit) return {matches, hasMore: true, scannedLines, longLines};
			matches.push({file: asRelative(root, file), line: line.line, text: snippet(line.text, match.index)});
		}
	}
	return {matches, hasMore: false, scannedLines, longLines};
}

async function readLines(root, file, {startLine, lineCount}) {
	if (!isLog(file)) throw new Error("请选择 .txt 或 .log 文件");
	const lines = [];
	for await (const line of logLines(root, file)) {
		if (line.line < startLine) continue;
		if (lines.length === lineCount) break;
		lines.push({
			line: line.line, text: snippet(line.text, 0, 2400),
			truncated: line.lineTruncated || line.text.length > 2400
		});
	}
	return {file: asRelative(root, file), lines};
}

const LOG_TIMESTAMP = /(?<![\d/-])(\d{4})([-/])(\d{2})\2(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?)?(?![\d/-])/g;

function timestampMs(match) {
	const [, year, , month, day, hour = "0", minute = "0", second = "0", fraction = ""] = match;
	if (+hour > 23 || +minute > 59 || +second > 59) return NaN;
	const date = new Date(0);
	date.setUTCFullYear(+year, +month - 1, +day);
	if (date.getUTCMonth() !== +month - 1 || date.getUTCDate() !== +day) return NaN;
	return date.setUTCHours(+hour, +minute, +second, +fraction.slice(0, 3).padEnd(3, "0"));
}

async function locate(root, scope, {start, end, center}) {
	const matches = [];
	const dateOnly = center === null;
	let longLines = 0;
	for await (const file of logFiles(scope)) {
		for await (const line of logLines(root, file)) {
			if (line.lineTruncated) longLines += 1;
			let best;
			for (const match of line.text.matchAll(LOG_TIMESTAMP)) {
				if (!dateOnly && !match[5]) continue;
				const timestamp = timestampMs(match);
				if (!Number.isFinite(timestamp) || timestamp < start || timestamp > end) continue;
				const distanceMs = dateOnly ? 0 : Math.abs(timestamp - center);
				if (!best || distanceMs < best.distanceMs) {
					best = {distanceMs, timestamp: match[0], index: match.index};
				}
			}
			if (!best || (matches.length === 10 && best.distanceMs >= matches[9].distanceMs)) continue;
			matches.push({
				file: asRelative(root, file), line: line.line,
				text: snippet(line.text, best.index), distanceMs: best.distanceMs, timestamp: best.timestamp
			});
			matches.sort((a, b) => a.distanceMs - b.distanceMs);
			if (matches.length > 10) matches.pop();
			if (dateOnly && matches.length === 10) return {matches, longLines};
		}
	}
	return {matches, longLines};
}

async function listFiles(root, scope, {limit}) {
	const files = [];
	for await (const file of logFiles(scope)) {
		if (files.length === limit) return {files, hasMore: true};
		files.push(asRelative(root, file));
	}
	return {files, hasMore: false};
}

const operations = {listFiles, search, readLines, locate};
const {root, path, operation, options} = workerData;
try {
	const scope = await resolveScope(root, path);
	parentPort.postMessage({result: await operations[operation](root, scope, options)});
} catch (error) {
	// Node's filesystem error strings can disclose the server's absolute paths.
	const message = error.code ? "日志文件无法读取，可能已移动或无权访问" : error.message;
	parentPort.postMessage({error: message});
}
