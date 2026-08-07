/**
 * 浏览器端流式计算文件 MD5（小写 hex），避免整文件读入内存。
 * 实现基于 RFC 1321 标准 MD5。
 */

function md5cycle(x: Int32Array, k: Int32Array) {
	let [a, b, c, d] = [x[0], x[1], x[2], x[3]];

	a = ff(a, b, c, d, k[0], 7, -680876936);
	d = ff(d, a, b, c, k[1], 12, -389564586);
	c = ff(c, d, a, b, k[2], 17, 606105819);
	b = ff(b, c, d, a, k[3], 22, -1044525330);
	a = ff(a, b, c, d, k[4], 7, -176418897);
	d = ff(d, a, b, c, k[5], 12, 1200080426);
	c = ff(c, d, a, b, k[6], 17, -1473231341);
	b = ff(b, c, d, a, k[7], 22, -45705983);
	a = ff(a, b, c, d, k[8], 7, 1770035416);
	d = ff(d, a, b, c, k[9], 12, -1958414417);
	c = ff(c, d, a, b, k[10], 17, -42063);
	b = ff(b, c, d, a, k[11], 22, -1990404162);
	a = ff(a, b, c, d, k[12], 7, 1804603682);
	d = ff(d, a, b, c, k[13], 12, -40341101);
	c = ff(c, d, a, b, k[14], 17, -1502002290);
	b = ff(b, c, d, a, k[15], 22, 1236535329);

	a = gg(a, b, c, d, k[1], 5, -165796510);
	d = gg(d, a, b, c, k[6], 9, -1069501632);
	c = gg(c, d, a, b, k[11], 14, 643717713);
	b = gg(b, c, d, a, k[0], 20, -373897302);
	a = gg(a, b, c, d, k[5], 5, -701558691);
	d = gg(d, a, b, c, k[10], 9, 38016083);
	c = gg(c, d, a, b, k[15], 14, -660478335);
	b = gg(b, c, d, a, k[4], 20, -405537848);
	a = gg(a, b, c, d, k[9], 5, 568446438);
	d = gg(d, a, b, c, k[14], 9, -1019803690);
	c = gg(c, d, a, b, k[3], 14, -187363961);
	b = gg(b, c, d, a, k[8], 20, 1163531501);
	a = gg(a, b, c, d, k[13], 5, -1444681467);
	d = gg(d, a, b, c, k[2], 9, -51403784);
	c = gg(c, d, a, b, k[7], 14, 1735328473);
	b = gg(b, c, d, a, k[12], 20, -1926607734);

	a = hh(a, b, c, d, k[5], 4, -378558);
	d = hh(d, a, b, c, k[8], 11, -2022574463);
	c = hh(c, d, a, b, k[11], 16, 1839030562);
	b = hh(b, c, d, a, k[14], 23, -35309556);
	a = hh(a, b, c, d, k[1], 4, -1530992060);
	d = hh(d, a, b, c, k[4], 11, 1272893353);
	c = hh(c, d, a, b, k[7], 16, -155497632);
	b = hh(b, c, d, a, k[10], 23, -1094730640);
	a = hh(a, b, c, d, k[13], 4, 681279174);
	d = hh(d, a, b, c, k[0], 11, -358537222);
	c = hh(c, d, a, b, k[3], 16, -722521979);
	b = hh(b, c, d, a, k[6], 23, 76029189);
	a = hh(a, b, c, d, k[9], 4, -640364487);
	d = hh(d, a, b, c, k[12], 11, -421815835);
	c = hh(c, d, a, b, k[15], 16, 530742520);
	b = hh(b, c, d, a, k[2], 23, -995338651);

	a = ii(a, b, c, d, k[0], 6, -198630844);
	d = ii(d, a, b, c, k[7], 10, 1126891415);
	c = ii(c, d, a, b, k[14], 15, -1416354905);
	b = ii(b, c, d, a, k[5], 21, -57434055);
	a = ii(a, b, c, d, k[12], 6, 1700485571);
	d = ii(d, a, b, c, k[3], 10, -1894986606);
	c = ii(c, d, a, b, k[10], 15, -1051523);
	b = ii(b, c, d, a, k[1], 21, -2054922799);
	a = ii(a, b, c, d, k[8], 6, 1873313359);
	d = ii(d, a, b, c, k[15], 10, -30611744);
	c = ii(c, d, a, b, k[6], 15, -1560198380);
	b = ii(b, c, d, a, k[13], 21, 1309151649);
	a = ii(a, b, c, d, k[4], 6, -145523070);
	d = ii(d, a, b, c, k[11], 10, -1120210379);
	c = ii(c, d, a, b, k[2], 15, 718787259);
	b = ii(b, c, d, a, k[9], 21, -343485551);

	x[0] = (x[0] + a) | 0;
	x[1] = (x[1] + b) | 0;
	x[2] = (x[2] + c) | 0;
	x[3] = (x[3] + d) | 0;
}

function cmn(q: number, a: number, b: number, x: number, s: number, t: number) {
	a = (a + q + x + t) | 0;
	return (((a << s) | (a >>> (32 - s))) + b) | 0;
}

function ff(a: number, b: number, c: number, d: number, x: number, s: number, t: number) {
	return cmn((b & c) | (~b & d), a, b, x, s, t);
}

function gg(a: number, b: number, c: number, d: number, x: number, s: number, t: number) {
	return cmn((b & d) | (c & ~d), a, b, x, s, t);
}

function hh(a: number, b: number, c: number, d: number, x: number, s: number, t: number) {
	return cmn(b ^ c ^ d, a, b, x, s, t);
}

function ii(a: number, b: number, c: number, d: number, x: number, s: number, t: number) {
	return cmn(c ^ (b | ~d), a, b, x, s, t);
}

function md5blk(s: Uint8Array) {
	const md5blks = new Int32Array(16);
	for (let i = 0; i < 64; i += 4) {
		md5blks[i >> 2] =
			s[i] + (s[i + 1] << 8) + (s[i + 2] << 16) + (s[i + 3] << 24);
	}
	return md5blks;
}

function rhex(n: number) {
	const hex = "0123456789abcdef";
	let s = "";
	for (let j = 0; j < 4; j++) {
		s += hex.charAt((n >> (j * 8 + 4)) & 0x0f) + hex.charAt((n >> (j * 8)) & 0x0f);
	}
	return s;
}

class Md5Hasher {
	private state = new Int32Array([1732584193, -271733879, -1732584194, 271733878]);
	private tail = new Uint8Array(64);
	private tailLen = 0;
	private size = 0;

	update(chunk: Uint8Array) {
		this.size += chunk.length;
		let offset = 0;
		if (this.tailLen > 0) {
			const need = 64 - this.tailLen;
			if (chunk.length < need) {
				this.tail.set(chunk, this.tailLen);
				this.tailLen += chunk.length;
				return;
			}
			this.tail.set(chunk.subarray(0, need), this.tailLen);
			md5cycle(this.state, md5blk(this.tail));
			this.tailLen = 0;
			offset = need;
		}
		for (; offset + 64 <= chunk.length; offset += 64) {
			md5cycle(this.state, md5blk(chunk.subarray(offset, offset + 64)));
		}
		if (offset < chunk.length) {
			this.tail.set(chunk.subarray(offset));
			this.tailLen = chunk.length - offset;
		}
	}

	digest(): string {
		const bits = this.size * 8;
		const padLen = (this.tailLen < 56 ? 56 : 120) - this.tailLen;
		const pad = new Uint8Array(padLen + 8);
		pad[0] = 0x80;
		const view = new DataView(pad.buffer);
		view.setUint32(padLen, bits >>> 0, true);
		view.setUint32(padLen + 4, Math.floor(bits / 0x100000000), true);
		this.update(pad);
		return (
			rhex(this.state[0]) + rhex(this.state[1]) + rhex(this.state[2]) + rhex(this.state[3])
		);
	}
}

const CHUNK = 2 * 1024 * 1024;

/** 流式读取 File/Blob，返回小写 MD5 hex */
export async function md5File(file: Blob): Promise<string> {
	const hasher = new Md5Hasher();
	let offset = 0;
	while (offset < file.size) {
		const end = Math.min(offset + CHUNK, file.size);
		const buf = await file.slice(offset, end).arrayBuffer();
		hasher.update(new Uint8Array(buf));
		offset = end;
	}
	return hasher.digest();
}
