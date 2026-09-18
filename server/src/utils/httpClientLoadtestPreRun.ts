import type {PreOpChainItem} from "./httpClientInherit.js";
import type {HttpOp} from "./httpClientTypes.js";
import type {
	LoadtestFrequency,
	LoadtestLocalOp,
	LoadtestPreRunEntry
} from "./httpClientLoadtestTypes.js";

const DEFAULT_FREQUENCY: LoadtestFrequency = "every-iter";

export function preRunKey(item: {
	source: PreOpChainItem["source"] | "step";
	sourceId: string;
	opIndex: number;
}): string {
	return `${item.source}:${item.sourceId}:${item.opIndex}`;
}

function overlayEntry(
	previousByKey: Map<string, LoadtestPreRunEntry>,
	source: LoadtestPreRunEntry["source"],
	sourceId: string,
	opIndex: number,
	fingerprint?: string
): LoadtestPreRunEntry {
	const key = preRunKey({source, sourceId, opIndex});
	const prev = previousByKey.get(key);
	if (prev) {
		return {
			key,
			source,
			sourceId,
			opIndex,
			enabled: prev.enabled,
			frequency: prev.frequency,
			fingerprint
		};
	}
	return {
		key,
		source,
		sourceId,
		opIndex,
		enabled: true,
		frequency: DEFAULT_FREQUENCY,
		fingerprint
	};
}

function inheritChangedFrom(chain: PreOpChainItem[], previous: LoadtestPreRunEntry[]): boolean {
	const prevBySource = new Map<string, LoadtestPreRunEntry[]>();
	for (const entry of previous) {
		if (entry.source === "step") continue;
		const list = prevBySource.get(entry.sourceId) ?? [];
		list.push(entry);
		prevBySource.set(entry.sourceId, list);
	}
	const chainBySource = new Map<string, PreOpChainItem[]>();
	for (const item of chain) {
		const list = chainBySource.get(item.sourceId) ?? [];
		list.push(item);
		chainBySource.set(item.sourceId, list);
	}
	const sourceIds = new Set([...prevBySource.keys(), ...chainBySource.keys()]);
	for (const sourceId of sourceIds) {
		const prevList = prevBySource.get(sourceId) ?? [];
		const chainList = chainBySource.get(sourceId) ?? [];
		if (prevList.length !== chainList.length) return true;
		const prevByKey = new Map(prevList.map((entry) => [entry.key, entry]));
		for (const item of chainList) {
			const key = preRunKey(item);
			const prev = prevByKey.get(key);
			if (!prev) return true;
			if (prev.fingerprint != null && prev.fingerprint !== item.fingerprint) return true;
		}
	}
	return false;
}

export function alignPreRun(
	chain: PreOpChainItem[],
	localOps: LoadtestLocalOp[],
	previous: LoadtestPreRunEntry[]
): {entries: LoadtestPreRunEntry[]; inheritChanged: boolean} {
	const previousByKey = new Map(previous.map((entry) => [entry.key, entry]));
	const entries: LoadtestPreRunEntry[] = [];
	for (const item of chain) {
		entries.push(overlayEntry(previousByKey, item.source, item.sourceId, item.opIndex, item.fingerprint));
	}
	localOps.forEach((op, opIndex) => {
		entries.push(overlayEntry(previousByKey, "step", op.id, opIndex, JSON.stringify(op)));
	});
	return {entries, inheritChanged: inheritChangedFrom(chain, previous)};
}

export function enabledOps(
	chain: PreOpChainItem[],
	localOps: LoadtestLocalOp[],
	entries: LoadtestPreRunEntry[],
	frequency: LoadtestFrequency
): HttpOp[] {
	const byKey = new Map(entries.map((entry) => [entry.key, entry]));
	const ops: HttpOp[] = [];
	for (const item of chain) {
		const entry = byKey.get(preRunKey(item));
		if (entry?.enabled && entry.frequency === frequency) ops.push(item.op);
	}
	localOps.forEach((op, opIndex) => {
		const entry = byKey.get(preRunKey({source: "step", sourceId: op.id, opIndex}));
		if (entry?.enabled && entry.frequency === frequency) ops.push(op);
	});
	return ops;
}
