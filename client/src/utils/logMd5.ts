// RFC 1321. The digest names cache files and is not used for authentication.
const CHUNK_BYTES = 1024 * 1024;
const SHIFTS = [
	7, 12, 17, 22,
	5, 9, 14, 20,
	4, 11, 16, 23,
	6, 10, 15, 21,
];
const CONSTANTS = Int32Array.from({length: 64}, (_, index) =>
	Math.floor(Math.abs(Math.sin(index + 1)) * 0x100000000),
);

function compress(state: Int32Array, words: Int32Array, buffer: ArrayBuffer, length: number) {
	const data = new DataView(buffer);
	for (let offset = 0; offset < length; offset += 64) {
		for (let word = 0; word < 16; word++) words[word] = data.getInt32(offset + word * 4, true);
		let a = state[0];
		let b = state[1];
		let c = state[2];
		let d = state[3];
		for (let step = 0; step < 64; step++) {
			let mix: number;
			let word: number;
			if (step < 16) {
				mix = (b & c) | (~b & d);
				word = step;
			} else if (step < 32) {
				mix = (d & b) | (~d & c);
				word = (5 * step + 1) & 15;
			} else if (step < 48) {
				mix = b ^ c ^ d;
				word = (3 * step + 5) & 15;
			} else {
				mix = c ^ (b | ~d);
				word = (7 * step) & 15;
			}
			const sum = (a + mix + CONSTANTS[step] + words[word]) | 0;
			const shift = SHIFTS[((step >>> 4) << 2) + (step & 3)];
			a = d;
			d = c;
			c = b;
			b = (b + ((sum << shift) | (sum >>> (32 - shift)))) | 0;
		}
		state[0] += a;
		state[1] += b;
		state[2] += c;
		state[3] += d;
	}
}

export async function logMd5(
	blob: Blob, progress?: (bytes: number) => void, onChunk?: (bytes: Uint8Array, start: number) => void,
): Promise<string> {
	const state = new Int32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]);
	const words = new Int32Array(16);
	const bytesInBlocks = blob.size - blob.size % 64;
	for (let start = 0; start < bytesInBlocks; start += CHUNK_BYTES) {
		const end = Math.min(start + CHUNK_BYTES, bytesInBlocks);
		const chunk = await blob.slice(start, end).arrayBuffer();
		compress(state, words, chunk, chunk.byteLength);
		onChunk?.(new Uint8Array(chunk), start);
		progress?.(end);
	}
	const remainder = blob.size - bytesInBlocks;
	const tail = new Uint8Array(remainder < 56 ? 64 : 128);
	if (remainder) {
		const last = new Uint8Array(await blob.slice(bytesInBlocks).arrayBuffer());
		tail.set(last);
		onChunk?.(last, bytesInBlocks);
	}
	tail[remainder] = 0x80;
	new DataView(tail.buffer).setBigUint64(tail.length - 8, BigInt(blob.size) * 8n, true);
	compress(state, words, tail.buffer, tail.length);
	const digest = new DataView(new ArrayBuffer(16));
	for (let index = 0; index < 4; index++) digest.setInt32(index * 4, state[index], true);
	return Array.from(new Uint8Array(digest.buffer), byte => byte.toString(16).padStart(2, "0")).join("");
}
