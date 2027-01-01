import {MiB} from "./jsonPages.ts";

export function saveDelay(bytes: number) {
	if (bytes <= MiB) return 500;
	if (bytes <= 10 * MiB) return 1500;
	if (bytes <= 100 * MiB) return 2000;
	return 3000;
}

export class InvalidDraft extends Error {
	readonly part?: number;
	constructor(message:string, part?:number) { super(message); this.part=part; }
}

export type SaveState = {phase:"saved" | "editing" | "saving" | "invalid" | "failed"; detail?:string; buffered?:boolean};

// Each edit restarts the idle period, including edits received during a write.
// An explicit flush also waits for changes made while the previous request was pending.
export class JsonAutosave {
	private state: SaveState = {phase:"saved"};
	private readonly cellState: SaveState = {phase:"editing",buffered:true};
	private commitCell?: () => void;
	private generation = 0;
	private timer?: ReturnType<typeof setTimeout>;
	private pending?: Promise<void>;
	private listeners = new Set<() => void>();
	private readonly save: () => Promise<void>;
	private readonly syncInput?: () => void;

	private readonly beforeFlush?:()=>void;
	constructor(save: () => Promise<void>, syncInput?: () => void, beforeFlush?:()=>void) {
		this.beforeFlush=beforeFlush;
		this.save = save;
		this.syncInput = syncInput;
	}

	snapshot = () => this.commitCell && this.state.phase === "saved" ? this.cellState : this.state;
	subscribe = (notify:()=>void) => {
		this.listeners.add(notify);
		return () => { this.listeners.delete(notify); };
	};

	private set(state:SaveState) {
		if (state.phase === this.state.phase && state.detail === this.state.detail && state.buffered === this.state.buffered) return;
		this.state = state;
		for (const notify of this.listeners) notify();
	}

	reset = () => {
		clearTimeout(this.timer);
		this.generation++;
		this.releaseCell();
		this.set({phase:"saved"});
	};

	// A tree/table cell lives outside the committed document until blur.
	// Cancelling it must preserve any earlier write, timer or error.
	holdCell = (commit:()=>void) => {
		this.commitCell = commit;
		for (const notify of this.listeners) notify();
		return () => {
			if (this.commitCell === commit) this.releaseCell();
		};
	};

	private releaseCell() {
		if (!this.commitCell) return;
		this.commitCell = undefined;
		for (const notify of this.listeners) notify();
	}

	// CodeMirror batches onChange. Guard the first keystroke immediately,
	// then let the measured document edit schedule the normal idle interval.
	bufferInput = () => {
		this.edit(0,true);
	};

	edit(bytes:number, buffered=false) {
		clearTimeout(this.timer);
		const generation = ++this.generation;
		this.set(buffered ? {phase:"editing",buffered:true} : {phase:"editing"});
		this.timer = setTimeout(() => {
			this.syncInput?.();
			void this.attempt(generation).catch(() => {});
		},saveDelay(bytes));
	}

	private async attempt(generation:number) {
		if (this.pending) await this.pending.catch(() => {});
		if (generation !== this.generation || this.state.phase === "saved") return;
		if (this.pending) return this.pending;
		this.set({phase:"saving"});
		this.pending = Promise.resolve().then(this.save).then(() => {
			if (generation === this.generation) this.set({phase:"saved"});
		}).catch(error => {
			if (generation !== this.generation) return;
			this.set({phase:error instanceof InvalidDraft ? "invalid" : "failed",
				detail:error instanceof Error ? error.message : "保存失败"});
			throw error;
		}).finally(() => { this.pending = undefined; });
		return this.pending;
	}

	flush = async () => {
		this.beforeFlush?.();
		for (;;) {
			this.commitCell?.();
			if (this.commitCell) throw Error("请先完成当前单元格编辑");
			this.syncInput?.();
			if (this.state.phase === "saved") return;
			clearTimeout(this.timer);
			await (this.pending ?? this.attempt(this.generation));
		}
	};
}
