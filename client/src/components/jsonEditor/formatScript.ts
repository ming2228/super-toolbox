import type {Language} from "./scriptEngine.ts";

export async function formatScript(lang:Language, code:string):Promise<string> {
	if (!code.trim()) return code;
	switch (lang) {
		case "lua": return formatLua(code);
		case "python": return formatPython(code);
		case "ruby": return formatRuby(code);
	}
	const {format} = await import("prettier/standalone");
	if (lang === "php") {
		const {default:php} = await import("@prettier/plugin-php/standalone");
		const result = await format("<?php\n" + code,{parser:"php",plugins:[php],tabWidth:4,...{phpVersion:"8.2"}});
		return result.replace(/^<\?php\s*/,"").trimEnd();
	}
	const parser = lang === "javascript" ? "babel" : "typescript";
	const syntax = lang === "javascript" ? await import("prettier/plugins/babel") : await import("prettier/plugins/typescript");
	return (await format(code,{parser,plugins:[syntax,(await import("prettier/plugins/estree")).default]})).trimEnd();
}

// Only replace horizontal whitespace next to parser-selected tokens. Keep newlines,
// comments and literal contents intact, including indentation within long strings.
function whitespace(code:string) {
	const edits = new Map<number,{to:number; spaces:number}>();
	function space(at:number) {
		let from = at, to = at;
		while (from && /[ \t]/.test(code[from-1])) from--;
		while (to < code.length && /[ \t]/.test(code[to])) to++;
		if (from && to < code.length && !/[\r\n]/.test(code[from-1]+code[to]))
			edits.set(from,{to,spaces:1});
	}
	function indent(at:number, spaces:number) {
		let from = at;
		while (from && /[ \t]/.test(code[from-1])) from--;
		if (!from || code[from-1] === "\n") edits.set(from,{to:at,spaces});
	}
	function result() {
		let out = "", pos = 0;
		for (const [from,{to,spaces}] of [...edits].sort(([a],[b]) => a-b)) {
			out += code.slice(pos,from) + " ".repeat(spaces);
			pos = to;
		}
		return out + code.slice(pos);
	}
	return {space,indent,result};
}

async function formatLua(code:string) {
	const {default:lua} = await import("luaparse");
	const {luaSource}=await import("./lintLuaRuby.ts");
	const masked=luaSource(lua,code);
	const unary = new Set<number>();
	lua.parse(masked,{luaVersion:"5.3",ranges:true,onCreateNode(node) {
		if (node.type === "UnaryExpression") unary.add((node as typeof node & {range:number[]}).range[0]);
	}});
	const lexer = lua.parse(masked,{luaVersion:"5.3",wait:true,comments:false});
	const edit = whitespace(code);
	const operators = new Set("= == ~= < <= > >= + - * / // % ^ .. & | ~ << >>".split(" "));
	let depth = 0;
	for (let token=lexer.lex();token.type!==1;token=lexer.lex()) {
		const [from,to] = token.range;
		const word = code.slice(from,to);
		if (/^(end|until|else|elseif|[}\])])$/.test(word)) depth--;
		edit.indent(from,depth*2);
		if (/^(then|do|repeat|else|function|[{\[(])$/.test(word)) depth++;
		if (operators.has(word) && !unary.has(from)) {
			edit.space(from);
			edit.space(to);
		} else if (word === "," || word === ";" || word === "return") edit.space(to);
	}
	return edit.result();
}

async function formatPython(code:string) {
	const {pythonLanguage} = await import("@codemirror/lang-python");
	const tree = pythonLanguage.parser.parse(code);
	const edit = whitespace(code);
	let depth = 0;
	tree.iterate({
		enter(node) {
			const {name,from,to} = node;
			if (node.type.isError) throw Error("Python 语法错误");
			if (name === "String" || name === "FormatString" || name === "Comment") return false;
			if (name === "Body") depth++;
			if (node.node.parent?.name === "Body" || node.node.parent?.name === "Script" ||
				/^(else|elif|except|finally)$/.test(name)) edit.indent(from,depth*4);
			if (/^(AssignOp|UpdateOp|CompareOp|BitOp|ArithOp)$/.test(name) &&
				node.node.parent?.name !== "UnaryExpression") {
				edit.space(from);
				edit.space(to);
			} else if (name === "," || name === ";" || name === "return" ||
				name === ":" && node.node.parent?.name !== "Slice") edit.space(to);
		},
		leave(node) {
			if (node.name === "Body") depth--;
		}
	});
	const result = edit.result();
	if (pythonLanguage.parser.parse(result).toString() !== tree.toString()) throw Error("无法安全调整 Python 缩进");
	return result;
}

async function formatRuby(code:string) {
	const ruby = await import("@ruby/prism/src/nodes.js");
	const {parsePrism} = await import("@ruby/prism/src/parsePrism.js");
	const {rubyParser} = await import("./lintRuby.ts");
	const bytes = new TextEncoder().encode(code);
	const parsed = parsePrism(await rubyParser(),bytes,{version:"3.3"});
	if (parsed.errors.length) throw Error("Ruby 语法错误：" + parsed.errors[0].message);
	const edit = whitespace(code);
	// Prism reports UTF-8 byte offsets, but JS slices use UTF-16 code units.
	const offsets = new Uint32Array(bytes.length+1);
	let units = 0;
	for (let i=0;i<bytes.length;i++) {
		offsets[i] = units;
		if (bytes[i] >= 240) units += 2;
		else if (bytes[i] >= 192 || bytes[i] < 128) units++;
	}
	offsets[bytes.length] = units;
	function visit(node:import("@ruby/prism/src/nodes.js").Node, depth:number) {
		const children = node.compactChildNodes();
		if (node instanceof ruby.StatementsNode) {
			for (const child of children) edit.indent(offsets[child.location.startOffset],depth*2);
			depth++;
		}
		if ("endKeywordLoc" in node && node.endKeywordLoc) edit.indent(offsets[node.endKeywordLoc.startOffset],(depth-1)*2);
		if (node instanceof ruby.ElseNode) edit.indent(offsets[node.location.startOffset],(depth-1)*2);
		const op = node instanceof ruby.CallNode ? node.equalLoc ?? (!node.callOperatorLoc && node.arguments_ ? node.messageLoc : null)
			: "operatorLoc" in node ? node.operatorLoc : null;
		if (op) {
			const from = offsets[op.startOffset], to = offsets[op.endOffset()];
			if (/^(?:=>|==|!=|<=|>=|=|[+*/%<>-])$/.test(code.slice(from,to))) {
				edit.space(from);
				edit.space(to);
			}
		}
		if (node instanceof ruby.AssocNode && !node.operatorLoc && code[offsets[node.key.location.endOffset()]-1] === ":")
			edit.space(offsets[node.key.location.endOffset()]);
		for (const child of children) {
			const from = offsets[child.location.startOffset];
			if ((node instanceof ruby.ArrayNode || node instanceof ruby.HashNode || node instanceof ruby.ArgumentsNode) &&
				code[from-1] === ",") edit.space(from);
			visit(child,depth);
		}
	}
	visit(parsed.value,0);
	return edit.result();
}

// A standalone expression may acquire a trailing semicolon. Accept a partial
// replacement only if formatting the enclosing program still gives the same text.
type Range={from:number;to:number};
export async function formatRanges(lang:Language,source:string,ranges:Range[]) {
	const canonical=await formatScript(lang,source);
	const edits=[];
	for(const {from,to} of ranges) {
		const part=source.slice(from,to);
		if(!part.trim()) continue;
		const leading=part.match(/^\s*/)?.[0]??"",trailing=part.match(/\s*$/)?.[0]??"";
		const start=from+leading.length;
		const indentation=source.slice(source.lastIndexOf("\n",start-1)+1,start).match(/^\s*/)?.[0]??"";
		const lines=part.trim().split("\n");
		const dedented=lines.map((line,i)=>i&&line.startsWith(indentation)?line.slice(indentation.length):line).join("\n");
		const formatted=(await formatScript(lang,dedented)).trim();
		const candidate=part.trimEnd().endsWith(";")?formatted:formatted.replace(/;$/,"");
		const wrap=(text:string)=>leading+text.replaceAll("\n","\n"+indentation)+trailing;
		edits.push({from,to,insert:wrap(candidate),full:wrap(formatted)});
	}
	// Validate the combined edit once per variant, not once per cursor.
	for(const key of ["insert","full"] as const) {
		let offset=0,output="";
		for(const edit of edits) {
			output+=source.slice(offset,edit.from)+edit[key];
			offset=edit.to;
		}
		try {
			if(await formatScript(lang,output+source.slice(offset))===canonical)
				return edits.map(edit=>({from:edit.from,to:edit.to,insert:edit[key]}));
		} catch { /* Retry with explicit statement terminators. */ }
	}
	throw Error("请选中完整语句或格式化全文");
}

export async function formatRange(lang:Language,source:string,from:number,to:number) {
	return (await formatRanges(lang,source,[{from,to}]))[0]?.insert??source.slice(from,to);
}
