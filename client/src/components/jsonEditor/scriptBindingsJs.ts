import ts from "typescript";
import type {Analysis,Binding} from "./scriptBindings.ts";

export function analyzeJs(lang:"javascript"|"typescript",code:string):Analysis {
	const prefix = 'void function(){\n"use strict";\n';
	const file = ts.createSourceFile(lang === "javascript" ? "script.js" : "script.ts",
		prefix+code+"\n}",ts.ScriptTarget.ESNext,true);
	const program = ts.createProgram([file.fileName],{
		target:ts.ScriptTarget.ESNext,allowJs:true,noLib:true,noResolve:true,types:[]
	},{
		getSourceFile:name => name === file.fileName ? file : undefined,
		fileExists:name => name === file.fileName,
		readFile:name => name === file.fileName ? file.text : undefined,
		getDefaultLibFileName:() => "",
		getCurrentDirectory:() => "",
		getCanonicalFileName:name => name,
		useCaseSensitiveFileNames:() => true,
		getNewLine:() => "\n",
		writeFile:() => {}
	});
	const unsafe = new Set<string>();
	if (program.getSyntacticDiagnostics(file).length || file.statements.length !== 1) return {bindings:[],unsafe};
	const checker = program.getTypeChecker();
	const locals = new Map<ts.Symbol,Binding>();
	function visit(node:ts.Node):void {
		if (!ts.isIdentifier(node)) return ts.forEachChild(node,visit);
		const p = node.parent;
		const literal = ts.isShorthandPropertyAssignment(p) && p.name === node;
		const symbol = literal ? checker.getShorthandAssignmentValueSymbol(p) : checker.getSymbolAtLocation(node);
		const d = symbol?.valueDeclaration;
		if (!symbol || !d || !(ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d)
			|| ts.isFunctionDeclaration(d) || ts.isFunctionExpression(d) || ts.isClassDeclaration(d)
			|| ts.isClassExpression(d) || ts.isEnumDeclaration(d)) || !d.name || !ts.isIdentifier(d.name)) return;
		if (ts.isParameter(d) && ts.isParameterPropertyDeclaration(d,d.parent)) return;
		let binding = locals.get(symbol);
		if (!binding) {
			binding = {name:d.name.text,definition:d.name.getStart(file)-prefix.length,ranges:[]};
			locals.set(symbol,binding);
		}
		const shorthand = literal || (ts.isBindingElement(p) && ts.isObjectBindingPattern(p.parent)
			&& !p.propertyName && !p.dotDotDotToken && p.name === node);
		binding.ranges.push({from:node.getStart(file)-prefix.length,to:node.end-prefix.length,...(shorthand && {shorthand})});
	}
	visit(file);
	return {bindings:[...locals.values()],unsafe};
}
