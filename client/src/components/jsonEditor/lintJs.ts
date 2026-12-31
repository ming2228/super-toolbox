import {ScriptFields} from "./scriptFields.ts";
import ts from "typescript";
import {fieldIssue, type LintContext, type LintIssue} from "./lintTypes.ts";

// The worker has no filesystem or lib.d.ts. Model only the sandbox globals,
// leaving dynamic JSON values untyped. No script or dependency gets executed.
const globals = new Set(`ArrayBuffer BigInt BigInt64Array BigUint64Array Boolean DataView Decimal Error EvalError
Float32Array Float64Array Function Infinity Int8Array Int16Array Int32Array Map NaN Promise Proxy RangeError
ReferenceError RegExp Set Symbol SyntaxError TypeError URIError Uint8Array Uint8ClampedArray Uint16Array
Uint32Array WeakMap WeakSet dayjs decimal decodeURI decodeURIComponent encodeURI encodeURIComponent
escape eval isFinite isNaN parseFloat parseInt unescape globalThis AggregateError WeakRef FinalizationRegistry
JSON Math Object Array Date Number String Reflect console Record Partial Required Pick Omit Readonly ReadonlyArray
Exclude Extract NonNullable Parameters ReturnType Awaited PropertyKey`.split(/\s+/));
const builtins = {JSON, Math, Object, Array, Date, Number, String, Reflect, console:{log:0,info:0,debug:0,warn:0,error:0}};

function scriptProgram(file:ts.SourceFile) {
	const host:ts.CompilerHost = {
		getSourceFile:name => name === file.fileName ? file : undefined,
		fileExists:name => name === file.fileName,
		readFile:name => name === file.fileName ? file.text : undefined,
		getDefaultLibFileName:() => "",
		getCurrentDirectory:() => "",
		getCanonicalFileName:name => name,
		useCaseSensitiveFileNames:() => true,
		getNewLine:() => "\n",
		writeFile:() => {}
	};
	return ts.createProgram([file.fileName], {
		target:ts.ScriptTarget.ESNext, allowJs:true, checkJs:true, noLib:true, noResolve:true,
		types:[], noUnusedLocals:true, noImplicitReturns:true, skipLibCheck:true
	}, host);
}

function isBinding(node:ts.Identifier) {
	const parent = node.parent;
	return (ts.isVariableDeclaration(parent) || ts.isBindingElement(parent) || ts.isParameter(parent)
		|| ts.isFunctionDeclaration(parent) || ts.isFunctionExpression(parent) || ts.isClassDeclaration(parent)
		|| ts.isClassExpression(parent) || ts.isEnumDeclaration(parent)) && parent.name === node;
}

// Climb only through assignment patterns. A member's receiver (item in
// item.price = 1), a computed key and a default value are reads.
function isWrite(node:ts.Node):boolean {
	const p = node.parent;
	if (ts.isBinaryExpression(p)) return p.left === node && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
		&& p.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
	if (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p))
		return p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken;
	if (ts.isForOfStatement(p) || ts.isForInStatement(p)) return p.initializer === node;
	if (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p)
		|| ts.isTypeAssertionExpression(p) || ts.isSpreadElement(p) || ts.isSpreadAssignment(p)
		|| ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p)
		|| (ts.isShorthandPropertyAssignment(p) && p.name === node)
		|| (ts.isPropertyAssignment(p) && p.initializer === node)) return isWrite(p);
	return false;
}

export function lintJs(ctx:LintContext):LintIssue[] {
	if (!ctx.code.trim()) return [];
	const reserved = new Set([ctx.root,...ctx.reserved].filter(Boolean));
	const prefix = `void function(${[...reserved].join(",")}) {\n"use strict";\n`;
	const file = ts.createSourceFile(ctx.lang === "javascript" ? "script.js" : "script.ts",
		prefix + ctx.code + "\n}", ts.ScriptTarget.ESNext, true);
	const program = scriptProgram(file);
	const issues:LintIssue[] = [];
	function report(start:number, end:number, message:string, severity:LintIssue["severity"]="error", blocking=false) {
		const from = Math.max(0, Math.min(ctx.code.length - 1, start - prefix.length));
		const to = Math.max(from + 1, Math.min(ctx.code.length, end - prefix.length));
		issues.push({from,to,message,severity,blocking});
	}
	for (const d of program.getSyntacticDiagnostics(file)) {
		const start = d.start ?? prefix.length;
		report(start,start + (d.length ?? 1),ts.flattenDiagnosticMessageText(d.messageText,"\n"),"error",true);
	}
	if (issues.length) return issues;
	const statement = file.statements[0];
	const fn = ts.isExpressionStatement(statement) && ts.isVoidExpression(statement.expression)
		? statement.expression.expression : undefined;
	if (!fn || !ts.isFunctionExpression(fn) || file.statements.length !== 1) {
		report(statement.end - 1,statement.end,"脚本应为单个函数体","error",true);
		return issues;
	}
	const writes=new ScriptFields();
	const checker = program.getTypeChecker();
	const typeQueries = new Set<number>();
	let returnsValue = false;
	// Use the exact tree and offsets used for reads. A second, editor-oriented
	// parser can recover a valid assignment as two statements (e.g. (item.x) = 1).
	function trackWrite(node:ts.BinaryExpression | ts.DeleteExpression) {
		const remove=ts.isDeleteExpression(node);
		if (!remove && ![ts.SyntaxKind.EqualsToken,ts.SyntaxKind.QuestionQuestionEqualsToken,
			ts.SyntaxKind.BarBarEqualsToken].includes(node.operatorToken.kind)) return;
		let target=remove ? node.expression : node.left;
		while (ts.isParenthesizedExpression(target) || ts.isNonNullExpression(target)
			|| ts.isAsExpression(target) || ts.isTypeAssertionExpression(target)) target=target.expression;
		if (!(ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target))
			|| !ts.isIdentifier(target.expression) || target.expression.text!==ctx.root) return;
		const key=ts.isPropertyAccessExpression(target) ? target.name
			: ts.isStringLiteralLike(target.argumentExpression) ? target.argumentExpression : undefined;
		if (!key) return;
		let owner:ts.Node=node.parent;
		while (ts.isParenthesizedExpression(owner) ||
			(ts.isBinaryExpression(owner) && owner.operatorToken.kind===ts.SyntaxKind.EqualsToken)) owner=owner.parent;
		if (ts.isExpressionStatement(owner) && ts.isBlock(owner.parent))
			writes.record(key.text,node.end-prefix.length,owner.parent.end-prefix.length,!remove);
	}
	function visit(node:ts.Node, outer:boolean) {
		if (ts.isBinaryExpression(node) || ts.isDeleteExpression(node)) trackWrite(node);
		const start = node.getStart(file);
		if (ts.isIdentifier(node) && reserved.has(node.text) && (isBinding(node) || isWrite(node))) {
			report(start,node.end,`“${node.text}”是预置变量，不能重新声明或赋值`,"error",true);
		}
		if (ts.isTypeOfExpression(node) && ts.isIdentifier(node.expression)) typeQueries.add(node.expression.getStart(file));
		if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)
			&& Object.hasOwn(builtins,node.expression.text) && (reserved.has(node.expression.text) || !checker.getSymbolAtLocation(node.expression))
			&& !isWrite(node)) {
			const name = node.expression.text as keyof typeof builtins;
			const key = node.name.text;
			if (!(key in builtins[name])) {
				const suggestion = Object.getOwnPropertyNames(builtins[name]).find(method => method.startsWith(key));
				const hint = suggestion ? `，是否想用 ${name}.${suggestion}？` : "";
				report(node.name.getStart(file),node.name.end,`${name}.${key} 不存在${hint}`);
			}
		}
		if (outer && ts.isReturnStatement(node) && node.expression) returnsValue = true;
		if (outer && ctx.stage === "filter" && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
			let expr:ts.Node = node;
			while (ts.isParenthesizedExpression(expr.parent)) expr = expr.parent;
			const p = expr.parent;
			if (ts.isReturnStatement(p) || (ts.isIfStatement(p) && p.expression === expr))
				report(node.operatorToken.getStart(file),node.operatorToken.end,"过滤条件使用了赋值，是否想用 === 比较？","warning");
		}
		if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
			&& ts.isIdentifier(node.expression) && node.expression.text === ctx.root && !isWrite(node)) {
			const key = ts.isPropertyAccessExpression(node) ? node.name
				: ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression : undefined;
			if (key && !Object.hasOwn(Object.prototype,key.text)) {
				const quote = ts.isStringLiteralLike(key) ? 1 : 0;
				const issue = fieldIssue(ctx,key.text,key.getStart(file)+quote-prefix.length,key.end-quote-prefix.length);
				if (issue && !writes.has(key.text,issue.from)) issues.push(issue);
			}
		}
		ts.forEachChild(node, child => visit(child,outer && !ts.isFunctionLike(node)));
	}
	visit(fn.body,true);
	if (!returnsValue) {
		const first = fn.body.statements[1]?.getFirstToken(file);
		report(first?.getStart(file) ?? prefix.length,first?.end ?? prefix.length,"请用 return 返回脚本结果","warning");
	}
	for (const d of program.getSemanticDiagnostics(file)) {
		if (d.code === 7030) {
			const start = Math.max(prefix.length,d.start ?? 0);
			report(start,start+(d.length ?? 1),"部分路径缺少 return","warning");
			continue;
		}
		if (d.start === undefined || d.start < prefix.length) continue;
		const end = d.start + (d.length ?? 1);
		const name = file.text.slice(d.start,end);
		const message = ts.flattenDiagnosticMessageText(d.messageText,"\n");
		if ([2304,2552,18004,2580,2584,2591,2693].includes(d.code)) {
			if (globals.has(name) || typeQueries.has(d.start)) continue;
			const hint = ctx.root && ctx.fields.includes(name) ? `，是否想用 ${ctx.root}.${name}？` : "";
			report(d.start,end,`“${name}”未声明${hint}`);
		} else if ([2300,2451,2393].includes(d.code)) {
			if (!reserved.has(name)) report(d.start,end,`“${name}”重复声明`,"error",true);
		} else if ([1100,1101,1102,1103,1107,1108,1114,1115,1116,1155,1212,1308,1472,1473,18037].includes(d.code)) {
			report(d.start,end,message,"error",true);
		} else if (d.code === 2588) {
			report(d.start,end,`不能给常量“${name}”重新赋值`);
		} else if ([2448,2454,2322,2345,2349].includes(d.code)) {
			report(d.start,end,message);
		} else if ([6133,6198,6199].includes(d.code)) {
			report(d.start,end,`“${name}”未使用`,"info");
		}
	}
	return issues;
}
