import {parse, stringify} from "lossless-json";

// Match JSON.parse and the runtime decoders while keeping numeric tokens exact.
export function parseDatabaseJson(text:string) {
	return parse(text,undefined,{onDuplicateKey:({newValue}) => newValue});
}

type RecordInput = {
	jsonKeys?:string[]; column:unknown; raw:unknown; data:unknown;
	row:Record<string,unknown>; rawRow:Record<string,unknown>
};

// data and row[column] are independent mutable objects, just as for short JSON.
export function restoreJson(item:RecordInput, decode:(text:string)=>unknown) {
	for (const key of item.jsonKeys ?? []) {
		const text = item.rawRow[key] as string;
		item.row[key] = decode(text);
		if (item.column === key) {
			item.raw = text;
			item.data = decode(text);
		}
	}
}

export function quickBatchInput(source:string) {
	if (!source.includes('"jsonKeys":[')) return;
	const items = parseDatabaseJson(source) as RecordInput[];
	if (!Array.isArray(items) || !items.some(item => item.jsonKeys?.length)) return;
	for (const item of items) restoreJson(item,parseDatabaseJson);
	// Pass long strings in a separate string array. Re-scanning megabytes of string
	// literals in the sandbox's lossless parser can exhaust its execution time.
	// Escape every user string beginning with the marker through the same pool.
	const pool = new Map<string,number>();
	const compact = stringify(items, (_,value) => {
		if (typeof value !== "string" || (value.length < 4096 && !value.startsWith("\0"))) return value;
		if (!pool.has(value)) pool.set(value,pool.size);
		return "\0" + pool.get(value);
	})!;
	return {compact,pool};
}
