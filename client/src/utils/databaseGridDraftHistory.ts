type CellValue = string | null | undefined;
type Drafts = Map<string, Map<number, string | null>>;
type DraftCell = {editId: string; column: number};
type Edit = DraftCell & {value: CellValue};
type Step = (DraftCell & {before: CellValue; after: CellValue})[];
export type GridDraftHistory = {drafts: Drafts; undo: Step[]; redo: Step[]};

export function createGridDraftHistory(): GridDraftHistory {
	return {drafts: new Map(), undo: [], redo: []};
}

// Last guard before creating the preview or applying SQL, including drafts
// restored from a parent tab. Never send a read-only column or an empty row.
export function gridDraftRows(drafts: Drafts, denied?: readonly number[]) {
	return [...drafts].flatMap(([editId, cells]) => {
		const changes = [...cells].flatMap(([column, value]) => denied?.includes(column) ? [] : [{column, value}]);
		return changes.length ? [{editId, changes}] : [];
	});
}

function applyStep(drafts: Drafts, step: Step, side: "before" | "after"): Drafts {
	const next = new Map(drafts);
	const rows = new Map<string, Map<number, string | null>>();
	for (const edit of step) {
		const {editId, column} = edit;
		let cells = rows.get(editId);
		if (!cells) {
			cells = new Map(drafts.get(editId));
			rows.set(editId, cells);
		}
		const value = edit[side];
		if (value === undefined) cells.delete(column);
		else cells.set(column, value);
	}
	for (const [key, cells] of rows) {
		if (cells.size) next.set(key, cells);
		else next.delete(key);
	}
	return next;
}

export function stageGridDrafts(history: GridDraftHistory, edits: Edit[], fromPaste: boolean): GridDraftHistory {
	const step: Step = edits.flatMap(({editId, column, value: after}) => {
		const before = history.drafts.get(editId)?.get(column);
		return before === after ? [] : [{editId, column, before, after}];
	});
	if (!step.length) return history;
	const drafts = applyStep(history.drafts, step, "after");
	if (fromPaste) return {drafts, undo: [...history.undo, step], redo: []};
	// Direct edits supersede paste history only for the cells they change.
	const cellKey = ({editId, column}: DraftCell) => `${editId}:${column}`;
	const edited = new Set(step.map(cellKey));
	const keepOtherCells = (steps: Step[]) => steps
		.map((entry) => entry.filter((cell) => !edited.has(cellKey(cell))))
		.filter((entry) => entry.length);
	return {drafts, undo: keepOtherCells(history.undo), redo: keepOtherCells(history.redo)};
}

export function moveGridDraftHistory(history: GridDraftHistory, redo: boolean, denied?: readonly number[]): GridDraftHistory {
	const source = redo ? history.redo : history.undo;
	const step = source.at(-1);
	// A paste may have been undone just before a script made a column read-only.
	if (!step || step.some(({column}) => denied?.includes(column))) return history;
	const remaining = source.slice(0, -1);
	const drafts = applyStep(history.drafts, step, redo ? "after" : "before");
	return redo ? {drafts, undo: [...history.undo, step], redo: remaining}
		: {drafts, undo: remaining, redo: [...history.redo, step]};
}
