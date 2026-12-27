import {useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type Dispatch, type KeyboardEvent, type RefObject, type SetStateAction} from "react";
import {App} from "antd";
import {normalizeDatabaseCellValue} from "../../../shared/databaseCellValues.ts";
import {databaseUpdateDeniedMessage, type DatabaseCell, type DatabaseCellEdits} from "../../../shared/databaseManager.ts";
import manager from "../http/databaseManager.ts";
import {createGridDraftHistory, gridDraftRows, moveGridDraftHistory, stageGridDrafts, type GridDraftHistory} from "../utils/databaseGridDraftHistory.ts";
import type {LoadDatabaseCellText} from "./DatabaseCellPreview.tsx";
import type {DatabaseGridEditing} from "./DatabaseGridToolbar.tsx";
import {databaseCellText} from "./databaseColumnFilter.tsx";

type GridRow = {cells: DatabaseCell[]; editId?: string};
type Address<Row> = {row: Row; column: number};
type Selection<Row> = {anchor: Address<Row>; end: Address<Row>};
type Edit<Row> = Address<Row> & {value: string | null | undefined};
type ContextPosition = {x: number; y: number};
export type GridDraftHistoryControl = {
	value: GridDraftHistory;
	update: Dispatch<SetStateAction<GridDraftHistory>>;
};

const createDraftActionQueue = () => ({tail: Promise.resolve()});

let pendingClipboardSave = Promise.resolve();

function saveAfterCopy(copied: Promise<string[] | undefined>, onFailure: () => void): void {
	pendingClipboardSave = Promise.all([pendingClipboardSave, copied]).then(async ([, cells]) => {
		if (!cells) return;
		const response = await manager.saveClipboard(cells);
		if (!response.success) onFailure();
	}).catch(onFailure);
}

function focusGrid(grid: HTMLDivElement | null): void {
	if (!grid) return;
	grid.focus({preventScroll: true});
	// Focusing the grid can leave a native text selection in the SQL editor.
	const selection = grid.ownerDocument.getSelection();
	if (selection && !selection.isCollapsed) selection.removeAllRanges();
}

function writePlainText(text: string, focus: HTMLElement | null) {
	if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
	const input = document.createElement("textarea");
	input.value = text;
	input.style.cssText = "position:fixed;left:-9999px;top:0";
	document.body.append(input);
	try {
		input.select();
		if (!document.execCommand("copy")) throw new Error("无法写入剪贴板");
	} finally {
		input.remove();
		focus?.focus({preventScroll: true});
	}
}

export function useDatabaseGridEdits<Row extends GridRow>({
	gridRef, rows, dataSource, page, editing, busy, loadCellText, draftHistory, updateDeniedColumns, displayValue, localCopy = false,
}: {
	gridRef: RefObject<HTMLDivElement | null>;
	rows?: readonly Row[];
	dataSource?: readonly Row[];
	page: number;
	editing?: DatabaseGridEditing;
	busy: boolean;
	loadCellText: LoadDatabaseCellText;
	localCopy?: boolean;
	draftHistory?: GridDraftHistoryControl;
	updateDeniedColumns?: readonly number[];
	displayValue: (row: Row, column: number) => string | null | undefined;
}) {
	const {message, notification} = App.useApp();
	const [localHistory, setLocalHistory] = useState(createGridDraftHistory);
	const {drafts} = draftHistory?.value ?? localHistory;
	const setHistory = draftHistory?.update ?? setLocalHistory;
	const hasControlledHistory = draftHistory !== undefined;
	const [selection, setSelection] = useState<Selection<Row>>();
	const [menu, setMenu] = useState<ContextPosition>();
	const fullTexts = useRef(new Map<string, string>());
	const draftActions = useRef(createDraftActionQueue());
	const session = editing?.session;

	useLayoutEffect(() => {
		if (!hasControlledHistory) setLocalHistory(createGridDraftHistory());
		fullTexts.current.clear();
		return () => {draftActions.current = createDraftActionQueue();};
	}, [dataSource, page, session, hasControlledHistory]);
	useLayoutEffect(() => {
		setSelection(undefined);
		setMenu(undefined);
	}, [rows, page, session]);
	useLayoutEffect(() => {
		if (busy) draftActions.current = createDraftActionQueue();
	}, [busy]);

	const rowNumbers = useMemo(() => new Map(rows?.map((row, index) => [row, index])), [rows]);
	const range = (value?: Selection<Row>) => {
		if (!value) return;
		const start = rowNumbers.get(value.anchor.row);
		const end = rowNumbers.get(value.end.row);
		if (start === undefined || end === undefined) return;
		return {
			top: Math.min(start, end), bottom: Math.max(start, end),
			left: Math.min(value.anchor.column, value.end.column), right: Math.max(value.anchor.column, value.end.column),
		};
	};
	const bounds = range(selection);
	const includesRow = (row: Row) => {
		const index = rowNumbers.get(row);
		return bounds !== undefined && index !== undefined && index >= bounds.top && index <= bounds.bottom;
	};
	const includes = ({row, column}: Address<Row>) => {
		return bounds !== undefined && includesRow(row) && column >= bounds.left && column <= bounds.right;
	};
	const addresses = (value = bounds): Address<Row>[] => {
		if (!value || !rows) return [];
		const selected: Address<Row>[] = [];
		for (let index = value.top; index <= value.bottom; index++) {
			const row = rows[index];
			if (!row) continue;
			for (let column = value.left; column <= value.right; column++) selected.push({row, column});
		}
		return selected;
	};

	const draft = useMemo<DatabaseCellEdits | undefined>(() => {
		if (!session || !drafts.size) return;
		const rows = gridDraftRows(drafts, updateDeniedColumns);
		if (rows.length) return {session, rows};
	}, [drafts, session, updateDeniedColumns]);

	const valueAt = ({row, column}: Address<Row>) => row.editId ? drafts.get(row.editId)?.get(column) : undefined;
	const columnAt = ({row, column}: Address<Row>) => row.editId && !updateDeniedColumns?.includes(column) ? editing?.column(column) : undefined;
	const originalAt = ({row, column}: Address<Row>): DatabaseCell => row.cells[column] ?? null;

	const stage = (edits: Edit<Row>[], fromPaste = false) => {
		if (busy || edits.some(cell => !columnAt(cell))) return;
		if (!fromPaste) draftActions.current = createDraftActionQueue();
		const changes = edits.flatMap(({row, column, value}) => row.editId ? [{editId: row.editId, column, value}] : []);
		setHistory((current) => stageGridDrafts(current, changes, fromPaste));
	};

	const clearDrafts = () => {
		draftActions.current = createDraftActionQueue();
		setHistory(createGridDraftHistory());
	};

	const select = (cell: Address<Row>, extend: boolean) => {
		setMenu(undefined);
		setSelection((current) => ({anchor: extend && current ? current.anchor : cell, end: cell}));
		focusGrid(gridRef.current);
	};

	const openMenu = (cell: Address<Row>, position: ContextPosition) => {
		if (!includes(cell)) select(cell, false);
		else focusGrid(gridRef.current);
		setMenu(position);
	};

	const textAt = (cell: Address<Row>, originalOnly = false) => {
		if (!originalOnly) {
			const display = displayValue(cell.row, cell.column);
			if (display !== undefined) return databaseCellText(display);
			const edited = valueAt(cell);
			if (edited !== undefined) return edited === null ? "NULL" : edited;
		}
		const value = originalAt(cell);
		return value && typeof value === "object" && value.kind === "truncated"
			? value.textId ? fullTexts.current.get(value.textId) : undefined
			: databaseCellText(value);
	};

	const fullTextAt = async (cell: Address<Row>, signal: AbortSignal, originalOnly: boolean): Promise<string> => {
		const current = textAt(cell, originalOnly);
		if (current !== undefined) return current;
		const original = originalAt(cell);
		if (!original || typeof original !== "object" || original.kind !== "truncated" || !original.textId) {
			throw new Error("完整内容已过期，请刷新后再复制");
		}
		return readOriginalText(original.textId, signal);
	};

	const readOriginalText = async (textId: string, signal: AbortSignal): Promise<string> => {
		const cached = fullTexts.current.get(textId);
		if (cached !== undefined) return cached;
		const response = await loadCellText(textId, signal);
		if (!response.success) throw new Error(response.message);
		if (!signal.aborted) fullTexts.current.set(textId, response.result.text);
		return response.result.text;
	};

	const copyToClipboard = async (selected: Address<Row>[], originalOnly = false): Promise<string[] | undefined> => {
		const controller = new AbortController();
		try {
			const texts = selected.map(cell => textAt(cell, originalOnly));
			if (texts.every((text) => text !== undefined)) {
				await writePlainText(texts.join("\n"), gridRef.current);
				return texts;
			}
			const read = async () => {
				const chunks: string[] = [];
				for (let offset = 0; offset < selected.length; offset += 6) {
					chunks.push(...await Promise.all(selected.slice(offset, offset + 6).map((cell) => fullTextAt(cell, controller.signal, originalOnly))));
				}
				return chunks;
			};
			const cells = read();
			if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
				await navigator.clipboard.write([new ClipboardItem({
					"text/plain": cells.then((values) => new Blob([values.join("\n")], {type: "text/plain"})),
				})]);
			} else await writePlainText((await cells).join("\n"), gridRef.current);
			return await cells;
		} catch (error) {
			controller.abort();
			void message.error(error instanceof Error ? error.message : "复制失败");
		}
	};

	const rememberCopy = (copied: Promise<string[] | undefined>) => {
		if (!localCopy) saveAfterCopy(copied, () => {void message.warning("已复制纯文本，无法保存单元格分隔信息");});
	};

	const onCopy = (event: ClipboardEvent<HTMLDivElement>) => {
		const target = event.target;
		if (target instanceof HTMLTextAreaElement && target.classList.contains("database-cell-preview-text")) {
			if (target.selectionStart !== target.selectionEnd) {
				rememberCopy(Promise.resolve([target.value.slice(target.selectionStart, target.selectionEnd)]));
			}
			return;
		}
		if (event.currentTarget.ownerDocument.activeElement !== event.currentTarget || !bounds) return;
		event.preventDefault();
		const selected = addresses();
		const texts = selected.map(cell => textAt(cell));
		if (texts.every((text) => text !== undefined)) {
			event.clipboardData.setData("text/plain", texts.join("\n"));
			rememberCopy(Promise.resolve(texts));
		} else rememberCopy(copyToClipboard(selected));
	};

	const queueDraftAction = (action: (isCurrent: () => boolean) => void | Promise<void>) => {
		const queue = draftActions.current;
		const isCurrent = () => draftActions.current === queue;
		queue.tail = queue.tail.then(async () => {
			if (isCurrent()) await action(isCurrent);
		}).catch(() => {
			if (isCurrent()) void message.error("无法处理粘贴内容");
		});
	};

	const paste = async (text: string, selected: Address<Row>[], isCurrent: () => boolean) => {
		if (!selected.length) return;
		let lines = [text];
		if (selected.length > 1 && /[\r\n]/.test(text)) {
			await pendingClipboardSave;
			if (!isCurrent()) return;
			const response = await manager.resolveClipboard(text);
			lines = response.success && Array.isArray(response.result)
				? response.result : text.split(/\r\n|\n|\r/);
		}
		if (!isCurrent()) return;
		if (lines.length !== 1 && lines.length !== selected.length) {
			void message.error("粘贴值数量与选区不匹配");
			return;
		}
		const updates: Edit<Row>[] = [];
		const needsOriginal: {textId: string; update: Edit<Row>}[] = [];
		for (const [index, cell] of selected.entries()) {
			const kind = columnAt(cell);
			if (!kind) {
				void message.error("选区包含不可编辑的单元格");
				return;
			}
			const value = normalizeDatabaseCellValue(kind, lines[lines.length === 1 ? 0 : index]!);
			if (value === undefined) {
				void message.error("粘贴值不合法");
				return;
			}
			const original = originalAt(cell);
			const update = {...cell, value: value === original ? undefined : value};
			if (original && typeof original === "object" && original.kind === "truncated" && original.textId &&
				typeof value === "string" && value.startsWith(original.text)) {
				needsOriginal.push({textId: original.textId, update});
			}
			updates.push(update);
		}
		const {signal} = new AbortController();
		for (let offset = 0; offset < needsOriginal.length; offset += 6) {
			await Promise.all(needsOriginal.slice(offset, offset + 6).map(async ({textId, update}) => {
				const original = await readOriginalText(textId, signal).catch(() => undefined);
				if (original === update.value) update.value = undefined;
			}));
			if (!isCurrent()) return;
		}
		stage(updates, true);
	};

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (busy || !editing || event.defaultPrevented || event.altKey || (!event.metaKey && !event.ctrlKey) || event.key.toLowerCase() !== "z" ||
			event.currentTarget.ownerDocument.activeElement !== event.currentTarget) return;
		event.preventDefault();
		const redo = event.shiftKey;
		queueDraftAction(() => setHistory((current) => moveGridDraftHistory(current, redo, updateDeniedColumns)));
	};

	const onPaste = (event: ClipboardEvent<HTMLDivElement>) => {
		if (busy || !bounds || event.currentTarget.ownerDocument.activeElement !== event.currentTarget) return;
		const selected = addresses();
		if (selected.some(({column}) => updateDeniedColumns?.includes(column))) {
			event.preventDefault();
			notification.warning({key: databaseUpdateDeniedMessage, title: databaseUpdateDeniedMessage, placement: "topRight"});
			return;
		}
		if (!editing) return;
		event.preventDefault();
		if (!selected.every(columnAt)) {
			void message.error("选区包含不可编辑的单元格");
			return;
		}
		const text = event.clipboardData.getData("text/plain");
		queueDraftAction((isCurrent) => paste(text, selected, isCurrent));
	};

	const pasteFromClipboard = () => {
		if (busy || !editing) return;
		const selected = addresses();
		if (!selected.length || !selected.every(columnAt)) return;
		const clipboardText = navigator.clipboard?.readText?.().catch(() => undefined);
		queueDraftAction(async (isCurrent) => {
			const text = await clipboardText;
			if (!isCurrent()) return;
			if (text === undefined) void message.error("无法读取剪贴板，请用 ⌘V 或 Ctrl+V 粘贴");
			else await paste(text, selected, isCurrent);
		});
	};

	const setNull = () => {
		if (busy || !editing) return;
		const selected = addresses();
		if (!selected.length || selected.some((cell) => !columnAt(cell)?.nullable)) return;
		stage(selected.map((cell) => ({...cell, value: originalAt(cell) === null ? undefined : null})));
	};

	const menuSelection = menu ? addresses() : [];
	const hasTransformed = menuSelection.some(({row, column}) => displayValue(row, column) !== undefined);
	return {
		draft, clearDrafts, stage, columnAt, valueAt, select, includes, includesRow,
		hasFocusCell: ({row, column}: Address<Row>) => selection?.end.row === row && selection.end.column === column,
		menu, setMenu, openMenu, onCopy, onPaste, onKeyDown,
		menuItems: [
			{key: "copy", label: hasTransformed ? "复制显示值" : "复制", disabled: !bounds},
			...(hasTransformed ? [{key: "copyOriginal", label: "复制原始值"}] : []),
			{key: "paste", label: "粘贴", disabled: busy || !menuSelection.length || !menuSelection.every(columnAt)},
			{key: "null", label: "设置为 NULL", disabled: busy || !menuSelection.length || !menuSelection.every((cell) => columnAt(cell)?.nullable)},
		],
		onMenuClick: (key: string) => {
			setMenu(undefined);
			if (key === "copy") rememberCopy(copyToClipboard(addresses()));
			else if (key === "copyOriginal") rememberCopy(copyToClipboard(addresses(), true));
			else if (key === "paste") pasteFromClipboard();
			else if (key === "null") setNull();
		},
	};
}
