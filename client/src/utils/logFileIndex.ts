import {logMd5} from "./logMd5";

export const LOG_PAGE_SIZE = 500;
const INDEX_CHUNK_BYTES = 1024 * 1024;
const PREVIEW_SEGMENT_BYTES = 8 * 1024;
const INITIAL_PREVIEW_BYTES = 128 * 1024;

export type LongLogLine = {number: number; start: number; end: number; next: number};
export type LogBlockSpan = {firstLine: number; start: number; end: number; long?: LongLogLine};

export class LogFileIndex {
	readonly offsets: number[];
	readonly longLines = new Map<number, LongLogLine[]>();
	readonly finished: Promise<LogFileIndex>;
	readonly digest?: Promise<string>;
	totalLines = 0;
	private complete = false;
	private failure?: {cause: unknown};
	private readonly waiters = new Set<() => void>();

	constructor(file: Blob, digestProgress?: (bytes: number) => void) {
		this.offsets = file.size ? [0] : [];
		const consume = this.lineScanner(file.size);
		if (digestProgress) this.digest = logMd5(file, digestProgress, consume);
		this.finished = (this.digest ?? this.scan(file, consume)).then(() => this, cause => {
			this.failure = {cause};
			throw cause;
		}).finally(() => {
			this.complete = true;
			this.notify();
		});
	}

	async throughBlock(block: number): Promise<void> {
		// The next checkpoint gives us this block's ending byte offset.
		while (!this.complete && this.offsets.length <= block) {
			await new Promise<void>(resolve => this.waiters.add(resolve));
		}
		if (this.failure) throw this.failure.cause;
	}

	private notify() {
		for (const resolve of this.waiters) resolve();
		this.waiters.clear();
	}

	private addLine(start: number, end: number, next: number, size: number) {
		const number = ++this.totalLines;
		if (end - start > PREVIEW_SEGMENT_BYTES) {
			const block = Math.ceil(number / LOG_PAGE_SIZE);
			const existing = this.longLines.get(block);
			const line = {number, start, end, next};
			if (existing) existing.push(line);
			else this.longLines.set(block, [line]);
		}
		if (number % LOG_PAGE_SIZE === 0 && next < size) this.offsets.push(next);
	}

	private lineScanner(size: number) {
		let lineStart = 0;
		return (bytes: Uint8Array, start: number) => {
			for (let newline = bytes.indexOf(10); newline !== -1; newline = bytes.indexOf(10, newline + 1)) {
				const end = start + newline;
				this.addLine(lineStart, end, end + 1, size);
				lineStart = end + 1;
			}
			if (start + bytes.length === size && lineStart < size) this.addLine(lineStart, size, size, size);
			this.notify();
		};
	}

	private async scan(file: Blob, consume: (bytes: Uint8Array, start: number) => void) {
		for (let start = 0; start < file.size; start += INDEX_CHUNK_BYTES) {
			consume(new Uint8Array(await file.slice(start, start + INDEX_CHUNK_BYTES).arrayBuffer()), start);
		}
	}
}

export function* logBlockSpans(index: LogFileIndex, block: number, size: number): Generator<LogBlockSpan> {
	let start = index.offsets[block - 1];
	let firstLine = (block - 1) * LOG_PAGE_SIZE + 1;
	for (const long of index.longLines.get(block) ?? []) {
		if (start < long.start) yield {firstLine, start, end: long.start};
		yield {firstLine: long.number, start: long.start, end: long.next, long};
		start = long.next;
		firstLine = long.number + 1;
	}
	const end = index.offsets[block] ?? size;
	if (start < end) yield {firstLine, start, end};
}

const decoder = new TextDecoder("utf-8", {ignoreBOM: true});

function withoutCR(text: string) {
	return text.endsWith("\r") ? text.slice(0, -1) : text;
}

export async function readLogLines(file: Blob, start: number, end: number): Promise<string[]> {
	if (end <= start) return [];
	let text = decoder.decode(await file.slice(start, end).arrayBuffer());
	if (start === 0) text = text.replace(/^\uFEFF/, "");
	const lines = text.split("\n");
	if (text.endsWith("\n")) lines.pop();
	return lines.map(withoutCR);
}

function afterContinuationBytes(bytes: Uint8Array, offset: number) {
	let end = offset;
	while (end < bytes.length && end < offset + 3 && (bytes[end] & 0xc0) === 0x80) end++;
	return end;
}

export async function readLogHead(file: Blob): Promise<string[]> {
	const bytes = new Uint8Array(await file.slice(0, INITIAL_PREVIEW_BYTES).arrayBuffer());
	const lines: string[] = [];
	for (let start = 0; start < bytes.length && lines.length < LOG_PAGE_SIZE;) {
		const newline = bytes.indexOf(10, start);
		const end = newline === -1 ? bytes.length : newline;
		const previewEnd = afterContinuationBytes(bytes, Math.min(end, start + PREVIEW_SEGMENT_BYTES));
		let text = decoder.decode(bytes.subarray(start, previewEnd));
		if (start === 0) text = text.replace(/^\uFEFF/, "");
		lines.push(withoutCR(text));
		start = end + 1;
	}
	return lines;
}

export async function readLongLogSegment(file: Blob, line: LongLogLine, index: number) {
	const length = line.end - line.start;
	const remainder = length % PREVIEW_SEGMENT_BYTES;
	let count = Math.ceil(length / PREVIEW_SEGMENT_BYTES);
	if (remainder > 0 && remainder <= 4) {
		const tail = new Uint8Array(await file.slice(line.end - remainder, line.end).arrayBuffer());
		const contentEnd = tail.at(-1) === 13 ? tail.length - 1 : tail.length;
		if (afterContinuationBytes(tail, 0) >= contentEnd) count--;
	}
	if (!Number.isInteger(index) || index < 0 || index >= count) throw new Error("该日志片段不存在");
	const start = line.start + index * PREVIEW_SEGMENT_BYTES;
	const end = Math.min(line.end, start + PREVIEW_SEGMENT_BYTES);
	const bytes = new Uint8Array(await file.slice(start, Math.min(line.end, end + 3)).arrayBuffer());
	// Move both boundaries forward to the same UTF-8 code point when a nominal cut falls inside one.
	const from = index === 0 ? 0 : afterContinuationBytes(bytes, 0);
	const to = afterContinuationBytes(bytes, end - start);
	let text = decoder.decode(bytes.subarray(from, to));
	if (start === 0) text = text.replace(/^\uFEFF/, "");
	if (end === line.end) text = withoutCR(text);
	return {number: line.number, text, segment: {index, count}, byteStart: start + from};
}

export async function readLogPrefixLength(file: Blob, start: number, end: number): Promise<number> {
	const text = decoder.decode(await file.slice(start, end).arrayBuffer());
	return text.length - Number(start === 0 && text.startsWith("\uFEFF"));
}
