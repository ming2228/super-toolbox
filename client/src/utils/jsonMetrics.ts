// Count valid members without parsing values or expanding pretty-printed text.
// Each nonempty nested container adds two line breaks, each comma adds one.
export function measureMembers(inner:string):[number,number] {
	let depth = 0, members = 0, lines = 0, previous = "";
	for (let i=0;i<inner.length;i++) {
		const c = inner[i];
		if (c === " " || c === "\t" || c === "\r" || c === "\n") continue;
		if (!members) members = lines = 1;
		if (c === '"') {
			while (++i < inner.length) {
				if (inner[i] === '"') break;
				if (inner[i] === "\\") i++;
			}
		} else if (c === "[" || c === "{") depth++;
		else if (c === "]" || c === "}") {
			depth--;
			if (previous !== "[" && previous !== "{") lines += 2;
		} else if (c === ",") {
			if (!depth) members++;
			lines++;
		}
		previous = c;
	}
	return [members,lines];
}
