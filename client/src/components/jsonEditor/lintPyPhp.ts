import {memberWrites} from "./scriptFields.ts";
import {php} from "@codemirror/lang-php";
import {pythonLanguage} from "@codemirror/lang-python";
import {fieldIssue, type LintContext, type LintIssue} from "./lintTypes.ts";

const phpParser = php({plain:true}).language.parser;
type SyntaxNode = ReturnType<typeof phpParser.parse>["topNode"];
const pythonNames = new Set(`Decimal _decimal json ast getcontext InvalidOperation Underflow
	abs all any ascii bin bool breakpoint bytearray bytes callable chr classmethod compile complex delattr dict
	dir divmod enumerate eval exec filter float format frozenset getattr globals hasattr hash help hex id input
	int isinstance issubclass iter len list locals map max memoryview min next object oct open ord pow print
	property range repr reversed round set setattr slice sorted staticmethod str sum super tuple type vars zip
	__import__ __name__ __debug__ Ellipsis NotImplemented BaseException Exception StopIteration GeneratorExit
	KeyboardInterrupt SystemExit StopAsyncIteration ExceptionGroup BaseExceptionGroup
	ArithmeticError AssertionError AttributeError BufferError EOFError ImportError ModuleNotFoundError
	IndexError KeyError LookupError MemoryError NameError UnboundLocalError OSError FileNotFoundError
	PermissionError TimeoutError ConnectionError IOError OverflowError ReferenceError RuntimeError
	NotImplementedError RecursionError SyntaxError IndentationError SystemError TypeError ValueError
	UnicodeError UnicodeDecodeError UnicodeEncodeError ZeroDivisionError Warning UserWarning RuntimeWarning`.split(/\s+/));
const phpGlobals = new Set(["GLOBALS","_SERVER","_GET","_POST","_FILES","_COOKIE","_SESSION","_REQUEST","_ENV","this"]);
const scopes = new Set(["FunctionDefinition","FunctionExpression","ArrowFunction","LambdaExpression","ClassDefinition","MethodDeclaration"]);
const patterns = new Set(["ArrayExpression","TupleExpression","ListExpression","ValueList","ParenthesizedExpression","Pair"]);

type Binding = {node:SyntaxNode; used:boolean; warn:boolean};
type Scope = {parent?:Scope; bindings:Map<string,Binding>; node?:SyntaxNode};

function children(node:SyntaxNode) {
	const list:SyntaxNode[] = [];
	for (let c=node.firstChild; c; c=c.nextSibling) if (!c.name.endsWith("Comment")) list.push(c);
	return list;
}

export function lintPyPhp(ctx:LintContext):LintIssue[] {
	const {code,root,reserved,stage} = ctx;
	if (!code.trim()) return [];
	const isPhp = ctx.lang === "php";
	const tree = (isPhp ? phpParser : pythonLanguage.parser).parse(code);
	const writes=memberWrites(ctx.lang,code,root,tree);
	const issues:LintIssue[] = [];
	const protectedNames = new Set([root,...reserved]);
	const phpFunctions = new Set(["transform","decimal","json_decode_exact","json_encode_exact"]);
	const text = (n:SyntaxNode) => code.slice(n.from,n.to);
	const nameOf = (n:SyntaxNode) => isPhp ? text(n).slice(1) : text(n);
	const bound = new Set<number>();
	const outer:Scope = {bindings:new Map()};
	let scope = outer;
	let returned = false;
	const locals:Binding[] = [];
	const reads:{node:SyntaxNode; scope:Scope}[] = [];

	function report(node:SyntaxNode, message:string, severity:LintIssue["severity"]="warning", blocking=false) {
		const from = Math.min(node.from,Math.max(0,code.length-1));
		issues.push({from,to:Math.min(code.length,Math.max(from+1,node.to)),severity,message,blocking});
	}

	// Only unpack actual assignment patterns. Variables inside a member or subscript are reads.
	function bind(node:SyntaxNode, warn=false) {
		if (patterns.has(node.name)) {
			for (const part of children(node)) {
				if (node.name === "Pair" && part.nextSibling?.name === "=>") continue;
				bind(part,warn);
			}
			return;
		}
		if (node.name !== "VariableName" || bound.has(node.from)) return;
		bound.add(node.from);
		const name = nameOf(node);
		if (protectedNames.has(name)) {
			report(node,`“${text(node)}”是预置变量，不能重新声明或赋值`,"error",true);
		} else if (!scope.bindings.has(name)) {
			const binding = {node,used:false,warn};
			scope.bindings.set(name,binding);
			locals.push(binding);
		}
	}

	function parameters(parts:SyntaxNode[]) {
		const names = new Set<string>();
		let expecting = true;
		for (const part of parts) {
			if (part.name === ",") expecting = true;
			const param = isPhp ? part.getChild("VariableName") : part.name === "VariableName" && expecting ? part : null;
			if (!param) continue;
			expecting = false;
			if (names.has(text(param))) report(param,`重复声明参数 ${text(param)}`,"error",true);
			names.add(text(param));
			bind(param);
		}
	}

	function imports(parts:SyntaxNode[]) {
		let local:SyntaxNode|undefined;
		let importing = false;
		for (const part of parts) {
			if (part.name === "import") importing = true;
			if (part.name === ",") {
				if (local) bind(local,true);
				local = undefined;
			} else if (part.name === "VariableName" && importing && (!local || part.prevSibling?.name === "as")) {
				local = part;
			}
		}
		if (local) bind(local,true);
	}

	function fields(node:SyntaxNode) {
		const base = node.firstChild;
		if (base?.name !== "VariableName" || nameOf(base) !== root) return;
		let target=node;
		while(target.parent?.name==="ParenthesizedExpression") target=target.parent;
		let next=target.nextSibling;
		while(next?.name.endsWith("Comment")) next=next.nextSibling;
		if (next?.name === "AssignOp" || next?.name === "TypeDef" || isPhp && next && text(next)==="??=") return;
		const property = node.getChild(isPhp ? "Name" : "PropertyName");
		const get = !isPhp && property && text(property) === "get" && node.nextSibling?.name === "ArgList";
		const index = get ? node.nextSibling : isPhp ? node : node.getChild("Subscript");
		const literal = index && children(index)[isPhp ? 2 : 1];
		let issue:LintIssue|undefined;
		if (literal?.name === "String" && /^(['"])[^\\]*\1$/.test(text(literal)) && !literal.firstChild) {
			issue = fieldIssue(ctx,text(literal).slice(1,-1),literal.from+1,literal.to-1);
		} else if (property && node.nextSibling?.name !== "ArgList") {
			issue = fieldIssue(ctx,text(property),property.from,property.to);
		}
		if (issue && !writes.has(code.slice(issue.from,issue.to),issue.from)) issues.push(issue);
	}

	tree.iterate({
		enter(ref) {
			const n = ref.node;
			if (n.type.isError) {
				// Lezer currently reports the legal foreach reference marker as an error.
				if (isPhp && text(n) === "&" && ["as","=>"].includes(n.prevSibling?.name ?? "") &&
					n.nextSibling?.name === "VariableName" && ["Pair","ForSpec"].includes(n.parent?.name ?? "")) return false;
				report(n,"语法错误，请检查此处的表达式或分隔符","error",true);
				return false;
			}
			if (n.name === "VariableName") {
				if (!bound.has(n.from) && n.parent?.name !== "ImportStatement" &&
					!(n.parent?.name === "ArgList" && n.nextSibling?.name === "AssignOp"))
					reads.push({node:n,scope});
				return;
			}
			if (!n.firstChild) return;
			if (isPhp && n.name === "FunctionDefinition") {
				const id = n.getChild("Name");
				if (id) {
					const name = text(id).toLowerCase();
					const key = `${n.parent?.from}:${n.parent?.name}:${name}`;
					if (phpFunctions.has(name) || phpFunctions.has(key)) report(id,`不能重复声明函数 ${text(id)}`,"error",true);
					phpFunctions.add(key);
				}
			}
			if (!isPhp && (n.name === "FunctionDefinition" || n.name === "ClassDefinition")) {
				const id = n.getChild("VariableName");
				if (id) bind(id);
			}
			const loop = !isPhp && n.getChild("for");
			if (scopes.has(n.name) || (loop && n.name !== "ForStatement")) {
				scope = {parent:scope,bindings:new Map(),node:n};
			}
			if (loop) {
				let target = false;
				for (const part of children(n)) {
					if (part.name === "for") target = true;
					else if (part.name === "in") target = false;
					else if (target) bind(part);
				}
			}
			switch (n.name) {
				case "ReturnStatement":
					if (scope === outer && children(n).some(c => c.name !== "return" && c.name !== ";")) returned = true;
					break;
				case "ParamList": parameters(children(n)); break;
				case "ImportStatement": if (!isPhp) imports(children(n)); break;
				case "AssignStatement": {
					const parts = children(n);
					const end = parts.findLastIndex(p => p.name === "AssignOp" || p.name === "TypeDef");
					for (const target of parts.slice(0,end)) bind(target,true);
					break;
				}
				case "NamedExpression": case "AssignmentExpression":
				case "VariableDeclarator": case "CapturePattern":
					bind(n.firstChild,n.name !== "NamedExpression");
					break;
				case "UpdateStatement": case "UpdateExpression": {
					const target = n.firstChild.name === "ArithOp" ? n.lastChild! : n.firstChild;
					if (target.name === "VariableName" && protectedNames.has(nameOf(target))) bind(target);
					break;
				}
				case "DeleteStatement": case "UnsetStatement":
				case "CatchDeclarator": case "GlobalDeclaration":
					for (const part of children(n)) if (part.name === "VariableName") bind(part);
					break;
				case "ForSpec": {
					const as = n.getChild("as");
					if (as) for (const part of children(n)) {
						if (part.from >= as.to && part.name === "Pair") children(part).forEach(c => bind(c));
						else if (part.from >= as.to) bind(part);
					}
					break;
				}
				case "TryStatement": case "WithStatement": {
					const parts = children(n);
					for (const [i,part] of parts.entries()) if (parts[i-1]?.name === "as") bind(part);
					break;
				}
				case "SubscriptExpression": case "MemberExpression": fields(n); break;
			}
			if (stage === "filter" && ["AssignmentExpression","NamedExpression","AssignStatement"].includes(n.name)) {
				let parent = n.parent;
				while (parent?.name === "ParenthesizedExpression") parent = parent.parent;
				if (["ReturnStatement","IfStatement","WhileStatement"].includes(parent?.name ?? "") ||
					(n.name === "AssignStatement" && n.firstChild.name === "MemberExpression"))
					report(n,"过滤条件中使用了赋值，是否想用 == 比较？");
			}
		},
		leave(ref) {
			if (scope.node?.from === ref.from && scope.node.name === ref.name) scope = scope.parent!;
		}
	});

	for (const {node,scope:current} of reads) {
		const name = nameOf(node);
		let owner:Scope|undefined = current;
		while (owner && !owner.bindings.has(name)) owner = owner.parent;
		if (owner) owner.bindings.get(name)!.used = true;
		else if (!protectedNames.has(name) && !(isPhp ? phpGlobals : pythonNames).has(name))
			report(node,`未声明的变量 ${text(node)}`,"error");
	}
	for (const {node,used,warn} of locals) {
		if (warn && !used && !nameOf(node).startsWith("_")) report(node,`变量 ${text(node)} 未使用`,"info");
	}
	if (!returned) report(tree.topNode.firstChild ?? tree.topNode,"缺少 return，脚本可能没有返回结果");
	return issues;
}
