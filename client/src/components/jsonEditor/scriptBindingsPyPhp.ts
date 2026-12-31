import {php} from "@codemirror/lang-php";
import {pythonLanguage} from "@codemirror/lang-python";
import type {Analysis,Binding} from "./scriptBindings.ts";

const phpParser = php({plain:true}).language.parser;
type Node = ReturnType<typeof phpParser.parse>["topNode"];
type Scope = {locals:Map<string,Binding>; parent?:Scope; captures?:Set<string>; classBody?:boolean; nonlocal?:Set<string>; globals?:Set<string>};

function children(node:Node) {
	const parts:Node[] = [];
	for (let n=node.firstChild;n;n=n.nextSibling) if (!n.name.endsWith("Comment")) parts.push(n);
	return parts;
}

export function analyzePyPhp(lang:"php"|"python",code:string):Analysis {
	const isPhp = lang === "php";
	const tree = (isPhp ? phpParser : pythonLanguage.parser).parse(code);
	const bindings:Binding[] = [];
	const unsafe = new Set<string>();
	const reads:{node:Node;scope:Scope}[] = [];
	const text = (n:Node) => code.slice(n.from,n.to);
	let invalid = false;

	function declare(n:Node,scope:Scope) {
		if (["ArrayExpression","TupleExpression","ListExpression","ValueList","ParenthesizedExpression","Pair"].includes(n.name)) {
			for (const part of children(n)) if (part.nextSibling?.name !== "=>") declare(part,scope);
		}
		if (n.name !== "VariableName") return;
		const name = text(n);
		if (scope.classBody) unsafe.add(name);
		if (scope.globals?.has(name) || scope.nonlocal?.has(name) || scope.locals.has(name) || scope.captures?.has(name)) return;
		const binding = {name,definition:n.from,ranges:[]};
		scope.locals.set(name,binding);
		bindings.push(binding);
	}
	function visit(n:Node,scope:Scope) {
		if (n.type.isError) {
			if (!(isPhp && text(n) === "&" && ["as","=>"].includes(n.prevSibling?.name ?? ""))) invalid = true;
			return;
		}
		if (n.name === "VariableName") {
			reads.push({node:n,scope});
			return;
		}
		if (!n.firstChild) return;
		if (isPhp && (n.name === "PropertyDeclaration" || n.name === "ClassMemberName")) return;
		if (isPhp && n.name === "NamedArgument") unsafe.add("$"+text(n.firstChild));
		const parts = children(n);
		if (["FunctionDefinition","FunctionExpression","ArrowFunction","LambdaExpression","ClassDefinition","MethodDeclaration"].includes(n.name)) {
			// Python functions close over the enclosing function, skipping class attributes.
			const inner:Scope = {locals:new Map(),parent:scope.classBody ? scope.parent : scope,classBody:n.name === "ClassDefinition"};
			if (isPhp && n.name !== "ArrowFunction") {
				inner.captures = new Set(n.getChild("UseList")?.getChildren("VariableName").map(text));
			}
			for (const part of parts) {
				if (!isPhp && part.name === "VariableName") {
					declare(part,scope);
					visit(part,scope);
				} else if (part.name === "ParamList") {
					let param = true;
					for (const p of children(part)) {
						if (p.name === ",") param = true;
						const id = isPhp ? p.getChild("VariableName") : param && p.name === "VariableName" ? p : null;
						if (id) {
							declare(id,inner);
							param = false;
						}
						// Python defaults are evaluated before entering the function.
						visit(p,id || isPhp ? inner : scope);
					}
				} else visit(part,part.name === "TypeDef" || part.name === "ArgList" ? scope : inner);
			}
			return;
		}
		if (!isPhp && n.getChild("for")) {
			const loop = n.name === "ForStatement" ? scope : {locals:new Map(),parent:scope};
			let target = false;
			const iterable = parts.findIndex(p => p.name === "in")+1;
			for (const [i,p] of parts.entries()) {
				if (p.name === "for") target = true;
				else if (p.name === "in") target = false;
				else if (target) declare(p,loop);
				visit(p,i === iterable ? scope : loop);
			}
			return;
		}
		switch (n.name) {
			case "AssignStatement": {
				const end = parts.findLastIndex(p => p.name === "AssignOp" || p.name === "TypeDef");
				for (const p of parts.slice(0,end)) declare(p,scope);
				break;
			}
			case "AssignmentExpression": case "VariableDeclarator": case "NamedExpression":
			case "CapturePattern": case "UpdateStatement":
				declare(n.firstChild,scope);
				break;
			case "ForSpec": {
				const as = n.getChild("as");
				if (as) for (const p of parts) if (p.from >= as.to) {
					if (p.name === "Pair") children(p).forEach(c => declare(c,scope));
					else declare(p,scope);
				}
				break;
			}
			case "CatchDeclarator":
				parts.forEach(p => declare(p,scope));
				break;
			case "WithStatement": case "TryStatement":
				for (const [i,p] of parts.entries()) if (parts[i-1]?.name === "as") declare(p,scope);
				break;
			case "ScopeStatement": case "GlobalDeclaration": {
				for (const p of parts) if (p.name === "VariableName") {
					if (n.getChild("nonlocal")) {
						(scope.nonlocal ??= new Set()).add(text(p));
						visit(p,scope);
					} else {
						(scope.globals ??= new Set()).add(text(p));
						unsafe.add(text(p));
					}
				}
				return;
			}
			case "ImportStatement":
				for (const p of parts) if (p.name === "VariableName") unsafe.add(text(p));
				return;
		}
		for (const p of parts) {
			if (n.name === "ArgList" && p.name === "VariableName" && p.nextSibling?.name === "AssignOp") {
				unsafe.add(text(p));
				continue;
			}
			visit(p,scope);
		}
	}
	visit(tree.topNode,{locals:new Map()});
	if (invalid) return {bindings:[],unsafe};
	// A read may occur before the assignment defining a Python local.
	for (const {node,scope} of reads) {
		const name = text(node);
		let owner:Scope|undefined = scope;
		while (owner && !owner.locals.has(name)) {
			if (owner.globals?.has(name) || (owner.captures && !owner.captures.has(name))) break;
			owner = owner.parent;
		}
		owner?.locals.get(name)?.ranges.push({from:node.from,to:node.to});
	}
	return {bindings,unsafe};
}
