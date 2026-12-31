import {javascriptLanguage,typescriptLanguage} from "@codemirror/lang-javascript";
import {php} from "@codemirror/lang-php";
import {pythonLanguage} from "@codemirror/lang-python";
import type {Language} from "./scriptEngine.ts";

export type FieldQuery={root:string;from:number;to:number};

type Node=ReturnType<typeof javascriptLanguage.parser.parse>["topNode"];
function nextToken(node:Node) {
	let next=node.nextSibling;
	while(next?.name.endsWith("Comment")) next=next.nextSibling;
	return next;
}

const phpLanguage=php({plain:true}).language;

// Visibility starts after the RHS, and ends with the enclosing statement
// list. Keep outer writes intact when an inner branch deletes a field.
export class ScriptFields {
	private writes=new Map<string,{from:number;to:number;present:boolean}[]>();

	record(key:string,from:number,to:number,present=true) {
		const events=this.writes.get(key) ?? [];
		events.push({from,to,present});
		this.writes.set(key,events);
	}

	has(key:string,pos:number) {
		return this.writes.get(key)?.findLast(e=>e.from<=pos && pos<e.to)?.present;
	}

	keysAt(pos:number) {
		return [...this.writes.keys()].filter(key=>this.has(key,pos));
	}
}

export function memberWrites(language:Language,code:string,root:string,tree?:ReturnType<typeof javascriptLanguage.parser.parse>) {
	const fields=new ScriptFields();
	if(!code.includes("=")) return fields;
	const php=language==="php";
	const python=language==="python";
	const parser=(php?phpLanguage:python?pythonLanguage:language==="typescript"?typescriptLanguage:javascriptLanguage).parser;
	const text=(node:Node)=>code.slice(node.from,node.to);
	const variable=php?"$"+root:root;
	(tree??parser.parse(code)).iterate({
		enter(ref) {
			if(ref.name!=="MemberExpression" && ref.name!=="SubscriptExpression") return;
			const node=ref.node, base=node.firstChild;
			let target=node;
			while(target.parent?.name==="ParenthesizedExpression") target=target.parent;
			const parent=target.parent;
			if(!parent || base?.name!=="VariableName" || text(base)!==variable) return;
			const property=node.getChild(php?"Name":"PropertyName");
			const pop=python && property && text(property)==="pop" && parent.name==="CallExpression";
			const index=pop?parent.getChild("ArgList"):python?node.getChild("Subscript"):node;
			const literal=pop && index?.firstChild ? nextToken(index.firstChild) : index?.getChild("String");
			const key=literal?.name==="String" && !literal.firstChild && /^(['"])[^\\]*\1$/.test(text(literal))
				? text(literal).slice(1,-1) : !pop && property ? text(property) : undefined;
			if(!key) return;
			const remove=pop || parent.name==="DeleteStatement" || parent.name==="UnsetStatement" ||
				parent.name==="UnaryExpression" && parent.firstChild?.name==="delete";
			let operator=nextToken(target);
			if(python && operator?.name==="TypeDef") operator=nextToken(operator);
			if(!remove && !((parent.name==="AssignmentExpression" || parent.name==="AssignStatement" ||
				php && parent.name==="UpdateExpression") &&
				operator && ["=","??=","||="].includes(text(operator)))) return;
			let owner=parent.parent;
			while(owner?.name==="ParenthesizedExpression" ||
				owner?.name==="AssignmentExpression" && owner.getChild(php?"AssignOp":"Equals")) owner=owner.parent;
			const assignedPop=pop && owner?.name==="AssignStatement" && owner.firstChild?.name==="VariableName";
			const statement=owner && (owner.name==="ExpressionStatement" || assignedPop)?owner:parent;
			const scope=statement.parent?.name==="StatementGroup"?statement.parent.parent:statement.parent;
			if(!scope || !["Block","Body","Script","Program"].includes(scope.name)) return;
			fields.record(key,parent.to,scope.to,!remove);
		}
	});
	return fields;
}
