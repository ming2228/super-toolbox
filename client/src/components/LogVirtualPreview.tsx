import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent} from "react";
import {Alert, Button, Empty, InputNumber, Spin} from "antd";
import {LOG_PAGE_SIZE, logPageOfLine, type LogLine, type LogPreviewBlock, type LogPreviewLine, type LogQuery} from "../utils/logAnalyzer";
import type {LogAnalyzerWorker} from "../utils/logAnalyzerWorker";
import {
	adjacentWindowStart, clampLogLine, LOG_WINDOW_LINES, logAnchorOffset, logRowAtOffset, logWindowAnchor,
	logWindowLayout, previewBlocksForWindow, windowLineCount, windowStartForLine, type LogWindowAnchor,
} from "../utils/logPreviewWindow";

const OVERHEAD_PX = 175;
const THUMB_HEIGHT = 36;
const numberFormat = new Intl.NumberFormat("zh-CN");

function isCanceled(error: unknown) {
	return error instanceof DOMException && error.name === "AbortError";
}

function errorMessage(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}

export function HighlightedLine({line}: {line: LogLine}) {
	if (!line.ranges?.length) return line.text;
	let cursor = 0;
	return <>
		{line.ranges.map(([start, end]) => {
			const before = line.text.slice(cursor, start);
			cursor = end;
			return <span key={start}>{before}<mark>{line.text.slice(start, end)}</mark></span>;
		})}
		{line.text.slice(cursor)}
	</>;
}

type BlockRequest = {query?: LogQuery; pending: Promise<LogPreviewBlock>};

function usePreviewBlocks(
	worker: LogAnalyzerWorker, fileId: number, query: LogQuery | undefined, firstLine: number, count: number, total: number | null,
) {
	const requests = useRef(new Map<number, BlockRequest>());
	const [loaded, setLoaded] = useState(new Map<number, LogPreviewBlock>());
	const [head, setHead] = useState<LogPreviewBlock>();
	const [error, setError] = useState("");
	const needsHead = firstLine <= LOG_PAGE_SIZE && total === null;

	useEffect(() => {
		if (!needsHead) {
			setHead(undefined);
			return;
		}
		let current = true;
		void worker.previewHead(fileId, query).then(data => {
			if (current) setHead(data);
		}, () => {}); // The full block request reports read errors.
		return () => { current = false; };
	}, [worker, fileId, query, needsHead]);

	useEffect(() => {
		let mounted = true;
		const blocks = previewBlocksForWindow(firstLine, count, total);
		setError("");
		setLoaded(previous => new Map(blocks.flatMap(block => {
			const item = previous.get(block);
			return item ? [[block, item] as const] : [];
		})));
		for (const block of requests.current.keys()) {
			if (!blocks.includes(block)) requests.current.delete(block);
		}
		for (const block of blocks) {
			let request = requests.current.get(block);
			if (!request || request.query !== query) {
				request = {query, pending: worker.previewBlock(fileId, block, query)};
				requests.current.set(block, request);
			}
			void request.pending.then(data => {
				if (mounted) setLoaded(previous => new Map(previous).set(block, data));
			}, reason => {
				if (requests.current.get(block) === request) requests.current.delete(block);
				if (mounted && !isCanceled(reason)) setError(errorMessage(reason));
			});
		}
		return () => { mounted = false; };
	}, [worker, fileId, query, firstLine, count, total]);

	return {loaded, head, error};
}

function LogPreviewText({line, loadSegment}: {
	line: LogPreviewLine;
	loadSegment: (number: number, segment: number) => Promise<LogPreviewLine>;
}) {
	const [segment, setSegment] = useState<{source: LogPreviewLine; data: LogPreviewLine}>();
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const visible = segment?.source === line ? segment.data : line;

	async function showSegment(index: number) {
		setPending(true);
		setError("");
		try {
			setSegment({source: line, data: await loadSegment(line.number, index)});
		} catch (reason) {
			if (!isCanceled(reason)) setError(errorMessage(reason));
		} finally {
			setPending(false);
		}
	}

	return <div className="log-analyzer-line-body">
		{visible.segment && <div className="log-analyzer-line-segment">
			<span>片段 {numberFormat.format(visible.segment.index + 1)} / {numberFormat.format(visible.segment.count)}</span>
			<Button size="small" disabled={pending || visible.segment.index === 0}
				onClick={() => void showSegment(visible.segment!.index - 1)}>上一段</Button>
			<Button size="small" disabled={pending || visible.segment.index + 1 === visible.segment.count}
				onClick={() => void showSegment(visible.segment!.index + 1)}>下一段</Button>
			{error && <small role="alert">{error}</small>}
		</div>}
		<code><HighlightedLine line={visible} /></code>
	</div>;
}

function FileScrollbar({line, total, onJump}: {line: number; total: number | null; onJump: (line: number) => void}) {
	const drag = useRef<{pointerId: number; inset: number} | undefined>(undefined);
	const [dragLine, setDragLine] = useState<number>();
	const position = clampLogLine(dragLine ?? line, total);
	const ratio = total && total > 1 ? (position - 1) / (total - 1) : 0;
	const enabled = total !== null && total > 1;

	function pointerLine(event: PointerEvent<HTMLDivElement>, inset: number) {
		const rect = event.currentTarget.getBoundingClientRect();
		const fraction = (event.clientY - rect.top - inset) / Math.max(1, rect.height - THUMB_HEIGHT);
		return clampLogLine(1 + Math.round(fraction * ((total ?? 1) - 1)), total);
	}

	function startDrag(event: PointerEvent<HTMLDivElement>) {
		if (!enabled || event.button !== 0) return;
		event.preventDefault();
		event.currentTarget.focus({preventScroll: true});
		const rect = event.currentTarget.getBoundingClientRect();
		const relative = event.clientY - rect.top - ratio * Math.max(0, rect.height - THUMB_HEIGHT);
		const inset = relative >= 0 && relative <= THUMB_HEIGHT ? relative : THUMB_HEIGHT / 2;
		drag.current = {pointerId: event.pointerId, inset};
		event.currentTarget.setPointerCapture(event.pointerId);
		setDragLine(pointerLine(event, inset));
	}

	function moveDrag(event: PointerEvent<HTMLDivElement>) {
		const state = drag.current;
		if (state?.pointerId === event.pointerId) setDragLine(pointerLine(event, state.inset));
	}

	function finishDrag(event: PointerEvent<HTMLDivElement>) {
		const state = drag.current;
		if (state?.pointerId !== event.pointerId) return;
		const target = pointerLine(event, state.inset);
		drag.current = undefined;
		setDragLine(undefined);
		onJump(target);
	}

	function keyNavigate(event: KeyboardEvent<HTMLDivElement>) {
		if (!enabled) return;
		const keyboardTargets: Record<string, number> = {
			ArrowUp: position - 1, ArrowDown: position + 1,
			PageUp: position - 25, PageDown: position + 25,
			Home: 1, End: total,
		};
		const target = keyboardTargets[event.key];
		if (typeof target !== "number") return;
		event.preventDefault();
		onJump(clampLogLine(target, total));
	}

	return <div className="log-analyzer-file-scrollbar" role="scrollbar" aria-label="整份日志滚动位置"
		aria-controls="log-analyzer-viewport" aria-orientation="vertical" aria-valuemin={1}
		aria-valuemax={total || 1} aria-valuenow={position} aria-valuetext={`第 ${numberFormat.format(position)} 行`}
		aria-disabled={!enabled} tabIndex={enabled ? 0 : -1}
		onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={finishDrag}
		onLostPointerCapture={() => {drag.current = undefined; setDragLine(undefined);}}
		onKeyDown={keyNavigate}>
		{enabled && <div className="log-analyzer-file-scrollbar-thumb"
			style={{top: `calc(${ratio * 100}% - ${ratio * THUMB_HEIGHT}px)`, height: THUMB_HEIGHT}} />}
		{dragLine !== undefined && <output className="log-analyzer-file-scrollbar-label"
			style={{top: `${ratio * 100}%`}}>第 {numberFormat.format(dragLine)} 行</output>}
	</div>;
}

export function LogVirtualPreview({worker, fileId, query, target, active, onLineJump}: {
	worker: LogAnalyzerWorker;
	fileId: number;
	query?: LogQuery;
	target: {line?: number};
	active: boolean;
	onLineJump: (line: number) => void;
}) {
	const [total, setTotal] = useState<number | null>(null);
	const [indexError, setIndexError] = useState("");
	const [firstLine, setFirstLine] = useState(() => windowStartForLine(target.line ?? 1, null));
	const [heights, setHeights] = useState(new Map<number, number>());
	const [scrollTop, setScrollTop] = useState(0);
	const [height, setHeight] = useState(0);
	const [jumpLine, setJumpLine] = useState<number | null>(null);
	const viewport = useRef<HTMLDivElement>(null);
	const observerRef = useRef<ResizeObserver | null>(null);
	const observedRows = useRef(new Set<HTMLDivElement>());
	const lastScroll = useRef(0);
	const pendingAnchor = useRef<LogWindowAnchor | undefined>({line: target.line ?? 1, within: 0});
	const pinnedLine = useRef(target.line);
	const previousTarget = useRef(target);
	const count = windowLineCount(firstLine, total);
	const layout = useMemo(() => logWindowLayout(firstLine, count, heights), [firstLine, count, heights]);
	const layoutRef = useRef(layout);
	const {loaded, head, error: blockError} = usePreviewBlocks(worker, fileId, query, firstLine, count, total);

	useEffect(() => {
		let current = true;
		void worker.previewTotal(fileId).then(lines => {
			if (current) setTotal(lines);
		}, reason => {
			if (current && !isCanceled(reason)) setIndexError(errorMessage(reason));
		});
		return () => { current = false; };
	}, [worker, fileId]);

	const observeRow = useCallback((element: HTMLDivElement | null) => {
		if (!element) return;
		observedRows.current.add(element);
		observerRef.current?.observe(element);
		return () => {
			observedRows.current.delete(element);
			observerRef.current?.unobserve(element);
		};
	}, []);

	useLayoutEffect(() => {
		const element = viewport.current;
		if (!active || !element) return;
		const observer = new ResizeObserver(entries => {
			const current = layoutRef.current;
			const measured = new Map<number, number>();
			for (const entry of entries) {
				if (entry.target === element) {
					if (pinnedLine.current !== undefined) pendingAnchor.current ??= {line: pinnedLine.current, within: 0};
					setHeight(element.clientHeight);
					continue;
				}
				const row = entry.target as HTMLDivElement;
				const line = Number(row.dataset.line);
				const index = line - current.firstLine;
				const size = row.offsetHeight;
				if (row.isConnected && index >= 0 && index + 1 < current.offsets.length
					&& size > 0 && size !== current.offsets[index + 1] - current.offsets[index]) {
					measured.set(line, size);
				}
			}
			if (!measured.size) return;
			pendingAnchor.current ??= pinnedLine.current === undefined
				? logWindowAnchor(current, element.scrollTop) : {line: pinnedLine.current, within: 0};
			setHeights(previous => {
				const next = new Map(previous);
				for (const [line, size] of measured) next.set(line, size);
				return next;
			});
		});
		observerRef.current = observer;
		observer.observe(element);
		observedRows.current.forEach(row => observer.observe(row));
		return () => {
			observer.disconnect();
			observerRef.current = null;
		};
	}, [active]);

	function moveWindow(first: number, anchor: LogWindowAnchor) {
		pendingAnchor.current = anchor;
		setFirstLine(first);
		setHeights(previous => new Map([...previous].filter(([line]) => line >= first && line < first + LOG_WINDOW_LINES)));
	}

	useLayoutEffect(() => {
		const previous = layoutRef.current;
		layoutRef.current = layout;
		const element = viewport.current;
		if (total && firstLine > Math.max(1, total - LOG_WINDOW_LINES + 1) && element) {
			const line = clampLogLine(logWindowAnchor(previous, element.scrollTop).line, total);
			moveWindow(windowStartForLine(line, total), {line, within: 0});
			return;
		}
		const anchor = pendingAnchor.current;
		if (!active || !element || !anchor || !count) return;
		pendingAnchor.current = undefined;
		element.scrollTop = logAnchorOffset(layout, anchor);
		lastScroll.current = element.scrollTop;
		setScrollTop(element.scrollTop);
	}, [active, count, firstLine, height, layout, total]);

	function seek(line: number) {
		const destination = clampLogLine(line, total);
		pinnedLine.current = destination;
		moveWindow(windowStartForLine(destination, total), {line: destination, within: 0});
	}

	useLayoutEffect(() => {
		if (previousTarget.current === target) return;
		previousTarget.current = target;
		seek(target.line ?? 1);
	}, [target]);

	function scroll() {
		const element = viewport.current;
		if (!element || !count) return;
		const offset = element.scrollTop;
		const direction = offset - lastScroll.current;
		lastScroll.current = offset;
		setScrollTop(offset);
		if (!direction || pendingAnchor.current) return;
		pinnedLine.current = undefined;
		const next = adjacentWindowStart(layout, offset, element.clientHeight, direction, total);
		if (next !== firstLine) moveWindow(next, logWindowAnchor(layout, offset));
	}

	const offsets = layout.offsets;
	const currentLine = clampLogLine(firstLine + logRowAtOffset(offsets, scrollTop), total);
	const firstVisible = logRowAtOffset(offsets, Math.max(0, scrollTop - OVERHEAD_PX));
	const lastVisible = logRowAtOffset(offsets, scrollTop + height + OVERHEAD_PX);
	function lineAt(number: number) {
		const block = logPageOfLine(number);
		return (loaded.get(block) ?? (block === 1 ? head : undefined))?.lines[(number - 1) % LOG_PAGE_SIZE];
	}
	const topRowLoaded = lineAt(currentLine) !== undefined;
	const error = indexError || blockError;
	const extent = offsets.at(-1) ?? 0;
	const wholeFileFits = total !== null && total === count && extent <= height;
	const atFileEnd = total !== null && firstLine + count - 1 === total && scrollTop + height >= extent - 1;

	return <>
		<div className="log-analyzer-preview-body">
			<div id="log-analyzer-viewport" className="log-analyzer-viewport" ref={viewport} onScroll={scroll}
				tabIndex={0} aria-label="日志内容" aria-busy={!topRowLoaded && total !== 0 && !error}>
				{error ? <Alert type="error" showIcon title={error} />
					: total === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="文件为空" />
						: <div className="log-analyzer-lines" style={{height: offsets.at(-1)}}>
							<div className="log-analyzer-visible-lines" style={{transform: `translateY(${offsets[firstVisible]}px)`}}>
								{Array.from({length: count ? lastVisible - firstVisible + 1 : 0}, (_, index) => {
									const number = firstLine + firstVisible + index;
									const line = lineAt(number);
									return <div key={number} ref={observeRow} className="log-analyzer-line" data-line={number}
										data-selected={line !== undefined && number === target.line}>
										<span aria-hidden>{number}</span>
										{line
											? <LogPreviewText line={line} loadSegment={(row, part) => worker.previewSegment(fileId, row, part, query)} />
											: <code className="log-analyzer-line-placeholder" aria-hidden>…</code>}
									</div>;
								})}
							</div>
						</div>}
			</div>
			<FileScrollbar line={atFileEnd ? total : currentLine} total={wholeFileFits ? null : total} onJump={seek} />
			{!topRowLoaded && total !== 0 && !error && <div className="log-analyzer-window-loading"><Spin size="small" /> 正在读取日志</div>}
		</div>
		<div className="log-analyzer-footer">
			<span>{total === 0 ? "0 行" : `第 ${numberFormat.format(currentLine)} 行`}
				{total === null ? <small>正在建立行索引</small> : total > 0 && <small>共 {numberFormat.format(total)} 行</small>}
			</span>
			<form className="log-analyzer-jump" onSubmit={event => {
				event.preventDefault();
				if (jumpLine !== null && Number.isSafeInteger(jumpLine)) onLineJump(clampLogLine(jumpLine, total));
			}}>
				<InputNumber aria-label="跳至日志行" min={1} max={total ?? undefined} precision={0}
					placeholder="行号" value={jumpLine} onChange={setJumpLine} disabled={!total} />
				<Button htmlType="submit" disabled={!total || jumpLine === null}>跳转</Button>
			</form>
		</div>
	</>;
}
