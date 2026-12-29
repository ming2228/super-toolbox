type Parser = WebAssembly.Exports & {
	memory: WebAssembly.Memory;
	input(length: number): number;
	parse(): number;
	convert(header: number): number;
	output(): number;
};

function loadExports(url: string) {
	return fetch(url).then(async response => {
		if (!response.ok) throw Error("解析模块加载失败");
		const {instance} = await WebAssembly.instantiate(await response.arrayBuffer(), {});
		return instance.exports as Parser;
	}).catch(() => null);
}

export async function loadParser(url: string) {
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();
	const api = await loadExports(url);
	if (!api) return null;
	return <T>(body: unknown): T | null => {
		const bytes = encoder.encode(JSON.stringify(body));
		const ptr = api.input(bytes.length);
		new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes);
		const length = api.parse();
		// Parsing can grow linear memory, invalidating the previous view.
		return JSON.parse(decoder.decode(new Uint8Array(api.memory.buffer, api.output(), length)));
	};
}

export function serve<T>(handler: (payload: T) => Promise<unknown>) {
	self.onmessage = async ({data: {id, payload}}) => {
		try {
			const result = payload === null ? null : await handler(payload);
			self.postMessage({id, result});
		} catch {
			self.postMessage({id, error: true});
		}
	};
}

// Copy output once. The next call may overwrite or grow the WASM allocation.
export async function binaryParser(url: string) {
	const api = await loadExports(url);
	if (!api) return null;
	return (input: Uint8Array, options?: unknown) => {
		const header = options ? new TextEncoder().encode(JSON.stringify(options)) : new Uint8Array();
		const length = header.length + input.length;
		const ptr = api.input(length);
		const memory = new Uint8Array(api.memory.buffer, ptr, length);
		memory.set(header);
		memory.set(input, header.length);
		const size = api.convert(header.length);
		return new Uint8Array(api.memory.buffer, api.output(), size).slice();
	};
}
