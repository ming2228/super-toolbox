export const MiB = 1024 * 1024;
export const pageThreshold = 10 * MiB;
export type PageIndex = {array: boolean; object: boolean; ranges: [number, number][]; metrics?: [number,number][]};
export type LargeJson = Omit<PageIndex, "ranges"> & {parts: number; bytes: number; revision: number};

// Scan UTF-8 bytes so page offsets can be passed directly to Blob.slice.
// No number is converted to a JS number and no object tree is materialized.
export async function indexJson(blob: Blob, progress: (n: number) => void): Promise<PageIndex> {
	const invalid = (at: number): never => { throw new Error("JSON 格式错误，字节位置 " + at); };
	const ranges: PageIndex["ranges"] = [];
	const metrics: [number,number][] = [];
	const raw: PageIndex["ranges"] = [];
	const stack: number[] = [];
	let expect: "value" | "key" | "colon" | "separator" | "end" = "value";
	let empty = false, string = false, escape = false, hex = 0, token = "";
	let root = 0, start = 0, lastComma = -1, count = 0, oversized = false, rawStart = 0;
	let lines = 0, memberLines = 1;
	const split = (at: number) => {
		ranges.push([start, at]);
		metrics.push([count,lines]);
		lines = 0;
		start = at + 1;
		lastComma = -1;
		count = 0;
	};
	const decoder = new TextDecoder("utf-8", {fatal:true});
	const bom = new Uint8Array(await blob.slice(0,3).arrayBuffer());
	const offset = bom[0] === 239 && bom[1] === 187 && bom[2] === 191 ? 3 : 0;
	rawStart = offset;
	for (let pos = offset; pos <= blob.size; pos += MiB) {
		const bytes = new Uint8Array(await blob.slice(pos, pos + MiB).arrayBuffer());
		const final = pos + bytes.length === blob.size;
		decoder.decode(bytes, {stream: !final});
		for (let i = 0; i < bytes.length + Number(final); i++) {
			const at = pos + i;
			const c = bytes[i] ?? 32;
			if (at - rawStart >= MiB - 3 && (c & 192) !== 128 && at < blob.size) {
				raw.push([rawStart, at]);
				rawStart = at;
			}
			if (string) {
				if (hex) {
					if (!((c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102))) invalid(at);
					hex--;
				} else if (escape) {
					if (c === 117) hex = 4;
					else if (!'"\\/bfnrt'.includes(String.fromCharCode(c))) invalid(at);
					escape = false;
				} else if (c === 92) escape = true;
				else if (c === 34) {
					string = false;
					if (expect === "key") expect = "colon";
					else expect = stack.length ? "separator" : "end";
				} else if (c < 32) invalid(at);
				continue;
			}
			const space = c === 32 || c === 9 || c === 10 || c === 13;
			if (token) {
				if (!space && c !== 44 && c !== 93 && c !== 125) {
					if (token.length > MiB) invalid(at);
					token += String.fromCharCode(c);
					continue;
				}
				if (!/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(token)) invalid(at);
				token = "";
				expect = stack.length ? "separator" : "end";
				empty = false;
			}
			if (space) continue;
			if (!root) { root = c; start = at + 1; }
			if (c === 93 || c === 125 || c === 44) {
				if (!stack.length || (expect !== "separator" && !(empty && c !== 44))) invalid(at);
				const parent = stack[stack.length - 1];
				if (stack.length === 1) {
					if (at - start > MiB && lastComma >= 0) split(lastComma);
					if (at - start > MiB || empty) oversized = true;
					lines += memberLines;
					memberLines = 1;
					// Avoid thousands of tiny requests for dense arrays of numbers.
					if ((++count >= 1000 && at - start >= 64 * 1024) || c !== 44) split(at);
					else lastComma = at;
				} else if (c === 44) memberLines++;
				else if (!empty) memberLines += 2;
				if (c === 44) {
					expect = parent === 123 ? "key" : "value";
					empty = false;
				} else {
					if (c !== parent + 2) invalid(at);
					stack.pop();
					expect = stack.length ? "separator" : "end";
					empty = false;
				}
			} else if (c === 58 && expect === "colon") expect = "value";
			else if (c === 34 && (expect === "key" || expect === "value")) { string = true; empty = false; }
			else if (expect !== "value") invalid(at);
			else if (c === 91 || c === 123) {
				stack.push(c);
				if (stack.length > 1000) oversized = true;
				expect = c === 123 ? "key" : "value";
				empty = true;
			} else token = String.fromCharCode(c);
		}
		progress(pos + bytes.length);
		if (final) break;
	}
	if (string || stack.length || expect !== "end") invalid(blob.size);
	if (oversized || !ranges.length) {
		raw.push([rawStart, blob.size]);
		return {array:false, object:false, ranges:raw};
	}
	return {array:root === 91, object:root === 123, ranges, metrics};
}
