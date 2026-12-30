type Scalar = string | number | boolean | null;
export type SampleField = {path:string[]; values:Scalar[]; array:boolean};

// The existing preview is a UTF-8 prefix and may end anywhere, even in the
// first member. Keep complete field values without trying to repair the JSON.
export function sampleDocument(text:string) {
	const source = text.slice(0,32*1024).trimStart();
	const object = source.startsWith("{");
	const keys:string[] = [];
	const fields = new Map<string,SampleField>();
	let pos = 1;

	function peek() {
		while (pos < source.length && /[ \r\t\n]/.test(source[pos])) pos++;
		return source[pos];
	}

	function skipString() {
		pos++;
		while (pos < source.length) {
			const c = source[pos++];
			if (c === '"') return true;
			if (c === "\\") pos++;
		}
		return false;
	}

	function readKey():string | undefined {
		if (peek() !== '"') return;
		const start = pos;
		if (!skipString() || peek() !== ":") return;
		const key:string = JSON.parse(source.slice(start,pos));
		pos++;
		return key;
	}

	// Never build arrays or descend recursively beyond the example depth.
	function skipContainer() {
		let depth = 0;
		do {
			const c = source[pos];
			if (c === '"') skipString();
			else {
				if (c === "[" || c === "{") depth++;
				if (c === "]" || c === "}") depth--;
				pos++;
			}
		} while (depth && pos < source.length);
	}

	function record(path:string[],value?:Scalar) {
		const id = JSON.stringify(path);
		let field = fields.get(id);
		if (!field) {
			if (fields.size >= 80) return;
			field = {path,values:[],array:false};
			fields.set(id,field);
		}
		if (value === undefined) field.array = true;
		else if (field.values.length < 32 && !field.values.includes(value)) field.values.push(value);
	}

	function readValue(path:string[]):void {
		const first = peek();
		if (first === "[") {
			record(path);
			return skipContainer();
		}
		if (first === "{") {
			if (path.length >= 3) return skipContainer();
			pos++;
			while (peek() === '"') {
				const key = readKey();
				if (key === undefined) return;
				readValue([...path,key]);
				if (peek() !== ",") break;
				pos++;
			}
			if (peek() === "}") pos++;
			return;
		}
		const start = pos;
		if (first === '"') {
			if (!skipString()) return;
		} else {
			while (pos < source.length && !/[,}\]\s]/.test(source[pos])) pos++;
			// A number at the cut may continue in the next chunk.
			if (pos === source.length || pos === start) return;
		}
		const value:Scalar = JSON.parse(source.slice(start,pos));
		if (typeof value === "number" && (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER)) return;
		record(path,value);
	}

	if (object || source.startsWith("[")) {
		try {
			for (let i=0;i<32 && pos<source.length;i++) {
				if (object) {
					const key = readKey();
					if (key === undefined) break;
					keys.push(key);
				}
				readValue([]);
				if (peek() !== ",") break;
				pos++;
			}
		} catch (error) {
			// An invalid draft can still provide useful earlier fields.
			if (!(error instanceof SyntaxError)) throw error;
		}
	}
	return {object,keys,fields:Array.from(fields.values())};
}
