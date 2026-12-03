import {logMd5} from "./logMd5";
import type {LogHits, LogSearchCache} from "./logSearchCache";

import {
	LOG_PAGE_SIZE, LogFileIndex, logBlockSpans, readLogHead, readLogLines,
	readLogPrefixLength, readLongLogSegment, type LogBlockSpan, type LongLogLine,
} from "./logFileIndex";

export {LOG_PAGE_SIZE} from "./logFileIndex";
export const DEFAULT_LOG_TIME_RANGE_MINUTES = 5;
const TIME_CANDIDATES = 10;
const WHOLE_LINE_HIGHLIGHT_BYTES = 128 * 1024;

export type LogQuery = {text: string; regex: boolean; caseSensitive: boolean};
export type LogRange = [start: number, end: number];
export type LogLine = {number: number; text: string; ranges?: LogRange[]};
export type LogPreviewLine = LogLine & {segment?: {index: number; count: number}};
export type LogPreviewBlock = {block: number; lines: LogPreviewLine[]};
export type LogPage = {page: number; totalPages: number; totalLines: number; lines: LogLine[]};
export type LogSearch = {
	query: LogQuery;
	files: {fileId: number; digest: string; count: number}[];
	total: number;
	cachedFiles: number;
};
export type LogSearchRow = LogLine & {fileId: number};
export type LogTimeCandidate = {fileId: number; page: number; number: number; timestamp: string; distance: number};
export type LogProgress = (percent: number) => void;

type LogTimeWindow = {start: number; end: number; center?: number};

export function isLogFile(name: string): boolean {
	return /\.(?:txt|log)$/i.test(name);
}

export function logPageOfLine(number: number): number {
	return Math.ceil(number / LOG_PAGE_SIZE);
}

export function rankLogTimeCandidates(candidates: LogTimeCandidate[]): LogTimeCandidate[] {
	const ranks = new Map<number, number>();
	const ranked = candidates.toSorted((a, b) => a.distance - b.distance || a.number - b.number).map(candidate => {
		const rank = ranks.get(candidate.fileId) ?? 0;
		ranks.set(candidate.fileId, rank + 1);
		return {candidate, rank};
	});
	// At equal distances, show each file's first candidate before its later hits.
	return ranked.sort((a, b) => a.candidate.distance - b.candidate.distance
		|| a.rank - b.rank || a.candidate.fileId - b.candidate.fileId)
		.slice(0, TIME_CANDIDATES).map(({candidate}) => candidate);
}

function readPage(file: Blob, index: LogFileIndex, page: number): Promise<string[]> {
	return readLogLines(file, index.offsets[page - 1], index.offsets[page] ?? file.size);
}

function compileQuery(query: LogQuery): RegExp {
	if (!query.text) throw new Error("请输入搜索内容");
	const source = query.regex ? query.text : query.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	try {
		return new RegExp(source, query.caseSensitive ? "gu" : "giu");
	} catch {
		throw new Error("正则表达式无效");
	}
}

function matchingRanges(text: string, pattern: RegExp, excerpt = false): LogRange[] {
	const ranges: LogRange[] = [];
	pattern.lastIndex = 0;
	let end = text.length;
	for (const match of text.matchAll(pattern)) {
		if (!match[0].length) continue;
		if (excerpt && ranges.length === 0) end = match.index + 172;
		if (match.index >= end) break;
		const matchEnd = Math.min(end, match.index + match[0].length);
		const last = ranges.at(-1);
		if (last?.[1] === match.index) last[1] = matchEnd;
		else ranges.push([match.index, matchEnd]);
	}
	return ranges;
}

async function longLinePreview(file: Blob, entry: LongLogLine, segment: number, query?: LogQuery, pattern?: RegExp) {
	const {byteStart, ...line} = await readLongLogSegment(file, entry, segment);
	if (!query || !pattern) return line;
	if (entry.end - entry.start > WHOLE_LINE_HIGHLIGHT_BYTES) {
		return query.regex ? line : {...line, ranges: matchingRanges(line.text, pattern)};
	}
	const [text] = await readLogLines(file, entry.start, entry.next);
	const start = await readLogPrefixLength(file, entry.start, byteStart);
	const end = start + line.text.length;
	const ranges: LogRange[] = [];
	for (const [from, to] of matchingRanges(text, pattern)) {
		if (from >= end) break;
		if (to > start) ranges.push([Math.max(0, from - start), Math.min(end, to) - start]);
	}
	return {...line, ranges};
}

function searchRow(fileId: number, number: number, text: string, pattern: RegExp): LogSearchRow {
	const ranges = matchingRanges(text, pattern, true);
	const start = Math.max(0, (ranges[0]?.[0] ?? 0) - 48);
	const end = (ranges[0]?.[0] ?? 0) + 172;
	const prefix = start > 0 ? "…" : "";
	return {
		fileId, number,
		text: prefix + text.slice(start, end) + (end < text.length ? "…" : ""),
		ranges: ranges.map(([from, to]) => [from - start + prefix.length, to - start + prefix.length]),
	};
}

const DATE = "(\\d{4})([-/])(\\d{2})\\2(\\d{2})";
const TIME_INPUT = new RegExp(`^${DATE}(?: (\\d{2}):(\\d{2}))?$`);
const LOG_TIMESTAMP = new RegExp(
	`(?<![\\d/-])${DATE}(?:[ T](\\d{2}):(\\d{2})(?::(\\d{2})(?:[.,](\\d+))?)?)?(?![\\d/-])`,
	"g",
);

export function isLogDateOnly(input: string): boolean {
	const match = TIME_INPUT.exec(input.trim());
	return match !== null && match[5] === undefined;
}

function toTime(match: RegExpExecArray): number {
	const [, year, , month, day, hour = "0", minute = "0", second = "0", fraction = ""] = match;
	if (+hour > 23 || +minute > 59 || +second > 59) return NaN;
	const date = new Date(0);
	date.setUTCFullYear(+year, +month - 1, +day);
	if (date.getUTCMonth() !== +month - 1 || date.getUTCDate() !== +day) return NaN;
	return date.setUTCHours(+hour, +minute, +second, +fraction.slice(0, 3).padEnd(3, "0"));
}

function closestTimeOnLine(line: string, window: LogTimeWindow) {
	let closest: {timestamp: string; distance: number} | undefined;
	for (const match of line.matchAll(LOG_TIMESTAMP)) {
		if (window.center !== undefined && match[5] === undefined) continue;
		const time = toTime(match);
		if (!Number.isFinite(time) || time < window.start || time > window.end) continue;
		const distance = window.center === undefined ? 0 : Math.abs(time - window.center);
		if (!closest || distance < closest.distance) closest = {timestamp: match[0], distance};
		if (distance === 0) break;
	}
	return closest;
}

export class LogAnalyzer {
	private readonly files: readonly Blob[];
	private readonly indexes = new Map<number, LogFileIndex>();
	private readonly digests = new Map<number, Promise<string>>();
	private readonly cache?: LogSearchCache;

	constructor(files: readonly Blob[], cache?: LogSearchCache) {
		this.files = files;
		this.cache = cache;
	}

	private digest(fileId: number, progress: (bytes: number) => void): Promise<string> {
		let pending = this.digests.get(fileId);
		if (!pending) {
			pending = logMd5(this.files[fileId], progress).catch(error => {
				this.digests.delete(fileId);
				throw error;
			});
			this.digests.set(fileId, pending);
		}
		return pending;
	}

	private getIndex(fileId: number): LogFileIndex {
		const file = this.files[fileId];
		if (!file) throw new Error("所选日志不存在");
		let index = this.indexes.get(fileId);
		if (!index) {
			index = new LogFileIndex(file);
			this.indexes.set(fileId, index);
			void index.finished.catch(() => this.indexes.delete(fileId));
		}
		return index;
	}

	private index(fileId: number) {
		return this.getIndex(fileId).finished;
	}

	async previewTotal(fileId: number): Promise<number> {
		return (await this.index(fileId)).totalLines;
	}

	async previewHead(fileId: number, query?: LogQuery): Promise<LogPreviewBlock> {
		const pattern = query && compileQuery(query);
		const lines = (await readLogHead(this.files[fileId])).map((text, index) => pattern
			? {number: index + 1, text, ranges: matchingRanges(text, pattern)} : {number: index + 1, text});
		return {block: 1, lines};
	}

	async previewBlock(fileId: number, block: number, query?: LogQuery): Promise<LogPreviewBlock> {
		const index = this.getIndex(fileId);
		await index.throughBlock(block);
		const file = this.files[fileId];
		const lines: LogPreviewLine[] = [];
		const pattern = query && compileQuery(query);
		for (const span of logBlockSpans(index, block, file.size)) {
			if (span.long) {
				lines.push(await longLinePreview(file, span.long, 0, query, pattern));
				continue;
			}
			let number = span.firstLine;
			for (const text of await readLogLines(file, span.start, span.end)) {
				lines.push(pattern ? {number: number++, text, ranges: matchingRanges(text, pattern)} : {number: number++, text});
			}
		}
		return {block, lines};
	}

	async previewSegment(fileId: number, number: number, segment: number, query?: LogQuery): Promise<LogPreviewLine> {
		const block = logPageOfLine(number);
		const index = this.getIndex(fileId);
		await index.throughBlock(block);
		const long = index.longLines.get(block)?.find(line => line.number === number);
		if (!long) throw new Error("该日志行没有可用片段");
		return longLinePreview(this.files[fileId], long, segment, query, query && compileQuery(query));
	}

	async page(fileId: number, page: number, query?: LogQuery): Promise<LogPage> {
		const index = await this.index(fileId);
		const totalPages = index.offsets.length;
		const current = Math.min(Math.max(page, 1), totalPages || 1);
		const pattern = query && compileQuery(query);
		const lines = totalPages ? await readPage(this.files[fileId], index, current) : [];
		return {
			page: current, totalPages, totalLines: index.totalLines,
			lines: lines.map((text, position) => {
				const number = (current - 1) * LOG_PAGE_SIZE + position + 1;
				return pattern ? {number, text, ranges: matchingRanges(text, pattern)} : {number, text};
			}),
		};
	}

	private async searchFile(fileId: number, pattern: RegExp, progress: (bytes: number) => void): Promise<LogHits> {
		const file = this.files[fileId];
		const index = await this.index(fileId);
		const runs: number[] = [];
		let count = 0;
		for (let page = 1; page <= index.offsets.length; page++) {
			for (const span of logBlockSpans(index, page, file.size)) {
				const lines = await readLogLines(file, span.start, span.end);
				for (let position = 0; position < lines.length; position++) {
					pattern.lastIndex = 0;
					if (!pattern.test(lines[position])) continue;
					const number = span.firstLine + position;
					if (runs.at(-1) === number - 1) runs[runs.length - 1] = number;
					else runs.push(number, number);
					count++;
				}
			}
			progress(index.offsets[page] ?? file.size);
		}
		return {count, runs};
	}

	async search(fileIds: number[], query: LogQuery, progress?: LogProgress): Promise<LogSearch> {
		const cache = this.cache;
		if (!cache) throw new Error("搜索需要日志目录的写入权限");
		const pattern = compileQuery(query);
		const files: LogSearch["files"] = [];
		let total = 0;
		let cachedFiles = 0;
		let completed = 0;
		let lastProgress = -1;
		const size = fileIds.reduce((sum, id) => sum + this.files[id].size, 0);
		const report = (bytes: number) => {
			const percent = size ? Math.floor((completed + bytes) * 100 / (2 * size)) : 100;
			if (percent !== lastProgress) {
				lastProgress = percent;
				progress?.(percent);
			}
		};
		for (const fileId of fileIds) {
			const fileSize = this.files[fileId].size;
			const digest = await this.digest(fileId, report);
			report(fileSize);
			const {count, cached} = await cache.remember(digest, query,
				() => this.searchFile(fileId, pattern, bytes => report(fileSize + bytes)));
			report(2 * fileSize);
			completed += 2 * fileSize;
			total += count;
			cachedFiles += Number(cached);
			files.push({fileId, digest, count});
		}
		return {query, files, total, cachedFiles};
	}

	async searchRows(search: LogSearch, offset: number, limit: number): Promise<LogSearchRow[]> {
		const pattern = compileQuery(search.query);
		const rows: LogSearchRow[] = [];
		for (const {fileId, digest, count} of search.files) {
			if (offset >= count) {
				offset -= count;
				continue;
			}
			const hits = await this.cache?.get(digest, search.query);
			if (hits?.count !== count) throw new Error("搜索缓存已变动，请重新搜索");
			const index = await this.index(fileId);
			let loadedPage = 0;
			let spans: LogBlockSpan[] = [];
			let span: LogBlockSpan | undefined;
			let text: string[] = [];
			const file = this.files[fileId];
			for (let i = 0; i < hits.runs.length; i += 2) {
				const first = hits.runs[i];
				const last = hits.runs[i + 1];
				if (last > index.totalLines) throw new Error("搜索缓存内容无效");
				const length = last - first + 1;
				if (offset >= length) {
					offset -= length;
					continue;
				}
				for (let number = first + offset; number <= last; number++) {
					const page = logPageOfLine(number);
					if (page !== loadedPage) {
						spans = [...logBlockSpans(index, page, file.size)];
						span = undefined;
						loadedPage = page;
					}
					if (!span || number - span.firstLine >= text.length) {
						span = spans.findLast(item => item.firstLine <= number)!;
						text = await readLogLines(file, span.start, span.end);
					}
					rows.push(searchRow(fileId, number, text[number - span.firstLine], pattern));
					if (rows.length === limit) return rows;
				}
				offset = 0;
			}
		}
		return rows;
	}

	async locate(
		fileIds: number[], input: string, rangeMinutes: number | null = DEFAULT_LOG_TIME_RANGE_MINUTES, progress?: LogProgress,
	): Promise<LogTimeCandidate[]> {
		const match = TIME_INPUT.exec(input.trim());
		const target = match ? toTime(match) : NaN;
		if (!match || !Number.isFinite(target)) throw new Error("请输入有效的日期或时间（精确到分钟）");
		let window: LogTimeWindow = {start: target, end: target + 86_400_000 - 1};
		if (match[5] !== undefined) {
			if (rangeMinutes === null || !Number.isSafeInteger(rangeMinutes) || rangeMinutes < 0) {
				throw new Error("时间范围须为非负整数分钟");
			}
			const radius = rangeMinutes * 60_000;
			window = {start: target - radius, end: target + radius, center: target};
		}
		const candidates: LogTimeCandidate[] = [];
		const size = fileIds.reduce((sum, id) => sum + this.files[id].size, 0);
		let scanned = 0;
		let lastProgress = -1;
		const report = (bytes: number) => {
			const percent = size ? Math.floor((scanned + bytes) * 100 / size) : 100;
			if (percent !== lastProgress) {
				lastProgress = percent;
				progress?.(percent);
			}
		};
		for (const fileId of fileIds) {
			const nearest = await this.locateFile(fileId, window, report);
			candidates.push(...nearest);
			scanned += this.files[fileId].size;
		}
		report(0);
		return rankLogTimeCandidates(candidates);
	}

	private async locateFile(
		fileId: number, window: LogTimeWindow, progress: (bytes: number) => void,
	): Promise<LogTimeCandidate[]> {
		const index = await this.index(fileId);
		const file = this.files[fileId];
		const candidates: LogTimeCandidate[] = [];
		for (let page = 1; page <= index.offsets.length; page++) {
			scanBlock: for (const span of logBlockSpans(index, page, file.size)) {
				const lines = await readLogLines(file, span.start, span.end);
				for (let position = 0; position < lines.length; position++) {
					const closest = closestTimeOnLine(lines[position], window);
					if (!closest) continue;
					const insertion = candidates.findIndex(candidate => candidate.distance > closest.distance);
					if (insertion !== -1 || candidates.length < TIME_CANDIDATES) {
						const number = span.firstLine + position;
						candidates.splice(insertion === -1 ? candidates.length : insertion, 0, {fileId, page, number, ...closest});
						if (candidates.length > TIME_CANDIDATES) candidates.pop();
					}
					if (window.center === undefined) break scanBlock;
				}
			}
			progress(index.offsets[page] ?? file.size);
		}
		return candidates;
	}
}
