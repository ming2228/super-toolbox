import {LOG_PAGE_SIZE} from "./logFileIndex";

export const LOG_WINDOW_LINES = 160;
const EDGE_LINES = 40;
const LINE_HEIGHT = 25;

export type LogWindowLayout = {firstLine: number; offsets: number[]};
export type LogWindowAnchor = {line: number; within: number};

export function clampLogLine(line: number, total: number | null): number {
	return Math.max(1, Math.min(line, total ?? Number.MAX_SAFE_INTEGER));
}

export function windowStartForLine(line: number, total: number | null): number {
	const lastStart = total === null ? Number.MAX_SAFE_INTEGER : Math.max(1, total - LOG_WINDOW_LINES + 1);
	return Math.max(1, Math.min(line - Math.floor(LOG_WINDOW_LINES / 2), lastStart));
}

export function windowLineCount(firstLine: number, total: number | null): number {
	return total === null ? LOG_WINDOW_LINES : Math.max(0, Math.min(LOG_WINDOW_LINES, total - firstLine + 1));
}

export function logWindowLayout(firstLine: number, count: number, heights: ReadonlyMap<number, number>): LogWindowLayout {
	const offsets = [0];
	for (let i = 0; i < count; i++) offsets.push(offsets[i] + (heights.get(firstLine + i) ?? LINE_HEIGHT));
	return {firstLine, offsets};
}

export function logRowAtOffset(offsets: number[], y: number): number {
	let lo = 0;
	let hi = Math.max(0, offsets.length - 2);
	while (lo < hi) {
		const mid = (lo + hi + 1) >>> 1;
		if (offsets[mid] <= y) lo = mid;
		else hi = mid - 1;
	}
	return lo;
}

export function logWindowAnchor(layout: LogWindowLayout, y: number): LogWindowAnchor {
	const index = logRowAtOffset(layout.offsets, y);
	return {line: layout.firstLine + index, within: y - layout.offsets[index]};
}

export function logAnchorOffset(layout: LogWindowLayout, anchor: LogWindowAnchor): number {
	const index = Math.max(0, Math.min(anchor.line - layout.firstLine, layout.offsets.length - 2));
	const height = (layout.offsets[index + 1] ?? 1) - layout.offsets[index];
	return layout.offsets[index] + Math.max(0, Math.min(anchor.within, height - 1));
}

export function adjacentWindowStart(
	layout: LogWindowLayout, top: number, height: number, direction: number, total: number | null,
): number {
	const {firstLine, offsets} = layout;
	const count = offsets.length - 1;
	if (direction < 0 && logRowAtOffset(offsets, top) < EDGE_LINES) {
		return Math.max(1, firstLine - LOG_WINDOW_LINES / 2);
	}
	if (direction > 0 && logRowAtOffset(offsets, top + height) >= count - EDGE_LINES) {
		const lastStart = total === null ? Number.MAX_SAFE_INTEGER : Math.max(1, total - LOG_WINDOW_LINES + 1);
		const topLine = firstLine + logRowAtOffset(offsets, top);
		return Math.min(lastStart, firstLine + LOG_WINDOW_LINES / 2, topLine);
	}
	return firstLine;
}

export function previewBlocksForWindow(firstLine: number, count: number, total: number | null): number[] {
	if (!count) return [];
	const first = Math.ceil(firstLine / LOG_PAGE_SIZE);
	const last = Math.ceil((firstLine + count - 1) / LOG_PAGE_SIZE);
	const lastBlock = total === null ? last + 1 : Math.ceil(total / LOG_PAGE_SIZE);
	const blocks: number[] = [];
	for (let block = Math.max(1, first - 1); block <= Math.min(lastBlock, last + 1); block++) blocks.push(block);
	return blocks;
}
