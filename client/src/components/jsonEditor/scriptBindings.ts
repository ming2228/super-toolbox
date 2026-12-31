import type {Language} from "./scriptEngine.ts";

type Range = {from:number; to:number; shorthand?:boolean};
export type Binding = {name:string; definition:number; ranges:Range[]};
export type Analysis = {bindings:Binding[]; unsafe:Set<string>};

async function analyze(lang:Language, code:string):Promise<Analysis> {
	switch (lang) {
		case "javascript": case "typescript":
			return (await import("./scriptBindingsJs.ts")).analyzeJs(lang,code);
		case "lua": return (await import("./scriptBindingsLua.ts")).analyzeLua(code);
		case "ruby": return (await import("./scriptBindingsRuby.ts")).analyzeRuby(code);
		default: return (await import("./scriptBindingsPyPhp.ts")).analyzePyPhp(lang,code);
	}
}

export async function scriptBindings(lang:Language,code:string):Promise<Binding[]> {
	return (await analyze(lang,code)).bindings;
}

const keywords:Record<Language,string> = {
	javascript:"break case catch class const continue debugger default delete do else enum export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof var void while with yield await eval arguments",
	typescript:"abstract as declare namespace type readonly keyof infer is asserts satisfies",
	php:"this GLOBALS _SERVER _GET _POST _FILES _COOKIE _SESSION _REQUEST _ENV",
	python:"False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield __debug__",
	lua:"and break do else elseif end false for function goto if in local nil not or repeat return then true until while _ENV",
	ruby:"begin end alias and break case class def defined do else elsif ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield __FILE__ __LINE__ __ENCODING__"
};

export async function renameBinding(lang:Language,code:string,position:number,name:string,reserved:string[]) {
	const {bindings,unsafe} = await analyze(lang,code);
	const target = bindings.find(b => b.ranges.some(r => position >= r.from && position <= r.to));
	if (!target) throw Error("请选择有本地声明的变量");
	const php = lang === "php";
	const plain = (s:string) => php ? s.replace(/^\$/,"") : s;
	const id = plain(name);
	const next = php ? "$"+id : id;
	if (next === target.name) return [];
	const pattern = lang === "lua" ? /^[a-zA-Z_]\w*$/
		: lang === "ruby" ? /^[a-z_]\w*$/
		: lang === "typescript" || lang === "javascript" ? /^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u
		: /^[_\p{ID_Start}]\p{ID_Continue}*$/u;
	const forbidden = (keywords[lang]+(lang === "typescript" ? " "+keywords.javascript : "")).split(" ");
	if (!pattern.test(id) || forbidden.includes(id) || (lang === "ruby" && /^_[1-9]$/.test(id))
		|| (lang === "python" && id.normalize("NFKC") !== id)) throw Error("新名称无效或为语言保留字");
	if (reserved.includes(id) || reserved.includes(plain(target.name)) || forbidden.includes(plain(target.name)))
		throw Error("不能重命名或覆盖预置变量");
	if (unsafe.has(target.name) || unsafe.has(next)) throw Error("存在无法安全重命名的引用");
	if (bindings.some(b => b.name === next)) throw Error("该名称已被声明");

	const changes = target.ranges.map(({from,to,shorthand}) => ({
		from,to,insert:shorthand ? target.name+": "+next : next
	})).sort((a,b) => a.from-b.from);

	// Reparse before returning any edits. Also catches an existing free read that
	// would become a reference to this local, and syntax-sensitive shorthand.
	const expected:number[] = [];
	const chunks:string[] = [];
	let start = 0, delta = 0;
	for (const {from,to,insert} of changes) {
		if (from < start || code.slice(from,to) !== target.name) throw Error("无法安全替换此标识符");
		chunks.push(code.slice(start,from),insert);
		delta += insert.length-(to-from);
		expected.push(to+delta-next.length);
		start = to;
	}
	const after = await analyze(lang,chunks.join("")+code.slice(start));
	const actual = after.bindings.filter(b => b.name === next).flatMap(b => b.ranges.map(r => r.from)).sort((a,b) => a-b);
	if (after.bindings.length !== bindings.length || actual.length !== expected.length || actual.some((p,i) => p !== expected[i]))
		throw Error("重命名会改变变量作用域或引用");
	return changes;
}
