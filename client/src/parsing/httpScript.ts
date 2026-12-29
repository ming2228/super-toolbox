import {getLineInfo, parse, type AnyNode, type MemberExpression} from "acorn";

const prefix = "async function anonymous(pm, console, require) {\n";

function syntaxError(code: string, offset: number, message: string) {
	const pos = Math.min(code.length, Math.max(0, offset - prefix.length));
	const {line, column} = getLineInfo(code, pos);
	return {error: {pos, line, column: column + 1, message}};
}

function member(node: MemberExpression) {
	if (!node.computed && node.property.type === "Identifier") return node.property.name;
	if (node.property.type === "Literal") return node.property.value;
}

// Match the HTTP runtime's AsyncFunction parameters and body, without compiling
// or running the source. Inspect direct pm references only, never variable values.
export function analyzeHttpScript(code: string) {
	const source = prefix + code + "\n}";
	let program;
	try {
		program = parse(source, {ecmaVersion: "latest"});
	} catch (error) {
		if (!(error instanceof SyntaxError) || !("pos" in error) || typeof error.pos !== "number") throw error;
		return syntaxError(code, error.pos, error.message.replace(/ \(\d+:\d+\)$/, ""));
	}
	const fn = program.body[0];
	if (fn.type !== "FunctionDeclaration" || fn.end !== source.length) {
		return syntaxError(code, fn.end - 1, "多余的右花括号");
	}
	const reads = new Set<string>();
	const writes = new Set<string>();
	let response = false, requests = 0, tests = 0;
	const stack: AnyNode[] = [fn.body];
	while (stack.length) {
		const node = stack.pop()!;
		if (node.type === "MemberExpression" && node.object.type === "Identifier" &&
			node.object.name === "pm" && member(node) === "response") response = true;
		if (node.type === "CallExpression" && node.callee.type === "MemberExpression") {
			const target = node.callee.object;
			const method = member(node.callee);
			if (target.type === "Identifier" && target.name === "pm") {
				if (method === "sendRequest") requests++;
				if (method === "test") tests++;
			}
			if (target.type === "MemberExpression" && member(target) === "environment" &&
				target.object.type === "Identifier" && target.object.name === "pm") {
				const key = node.arguments[0];
				if (key?.type === "Literal" && typeof key.value === "string") {
					if (method === "get") reads.add(key.value);
					if (method === "set") writes.add(key.value);
				}
			}
		}
		for (const child of Object.values(node)) {
			if (Array.isArray(child)) {
				for (const item of child) if (item?.type) stack.push(item);
			} else if (child?.type) stack.push(child);
		}
	}
	return {error: undefined, reads: [...reads], writes: [...writes], response, requests, tests};
}

export type ScriptAnalysis = ReturnType<typeof analyzeHttpScript>;
