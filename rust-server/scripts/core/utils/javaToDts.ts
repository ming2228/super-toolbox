import {parse} from "java-parser";
import type {CstNode} from "java-parser";

export interface JavaSourceInput {
	name?: string;
	content: string;
}

export interface JavaToDtsError {
	name?: string;
	message: string;
}

export interface JavaToDtsResult {
	dts: string;
	errors: JavaToDtsError[];
}

type CstElement = CstNode | {image?: string; startOffset?: number; children?: Record<string, CstElement[]>};

const PRIMITIVE_MAP: Record<string, string> = {
	void: "void",
	boolean: "boolean",
	byte: "number",
	short: "number",
	int: "number",
	long: "number",
	float: "number",
	double: "number",
	char: "string",
	String: "string",
	Object: "any",
	Integer: "number",
	Long: "number",
	Float: "number",
	Double: "number",
	Short: "number",
	Byte: "number",
	Character: "string",
	Boolean: "boolean"
};

function isCstNode(node: CstElement): node is CstNode {
	return typeof node === "object" && node !== null && "name" in node;
}

function collectTokenImages(node: CstElement): string[] {
	const out: {image: string; offset: number}[] = [];
	function walk(n: CstElement) {
		if (!n || typeof n !== "object") return;
		if ("image" in n && typeof n.image === "string") out.push({image: n.image, offset: n.startOffset ?? 0});
		if ("children" in n && n.children) {
			for (const arr of Object.values(n.children)) {
				if (Array.isArray(arr)) arr.forEach(walk);
			}
		}
	}
	walk(node);
	// CST children group tokens by grammar rule, so recurring commas, dots
	// and array brackets must be put back in lexical order before rendering.
	return out.sort((a, b) => a.offset - b.offset).map(token => token.image);
}

function findAll(node: CstElement, name: string): CstNode[] {
	const out: CstNode[] = [];
	function walk(n: CstElement) {
		if (!isCstNode(n)) return;
		if (n.name === name) out.push(n);
		if (n.children) {
			for (const arr of Object.values(n.children)) {
				if (Array.isArray(arr)) arr.forEach(walk);
			}
		}
	}
	walk(node);
	return out;
}

function findFirst(node: CstElement, name: string): CstNode | undefined {
	return findAll(node, name)[0];
}

function tokensToText(tokens: string[]): string {
	return tokens.join(" ").replace(/\s+/g, " ").trim();
}

function normalizeTypeSpacing(type: string): string {
	return type
		.replace(/\s*\.\s*/g, ".")
		.replace(/\s*<\s*/g, "<")
		.replace(/\s*>\s*/g, ">")
		.replace(/\s*\[\s*\]/g, "[]")
		.replace(/\s*,\s*/g, ", ")
		.replace(/\s+/g, " ")
		.trim();
}

function mapSimpleType(name: string): string {
	if (PRIMITIVE_MAP[name]) return PRIMITIVE_MAP[name];
	return name;
}

export function javaTypeToTs(javaType: string): string {
	const normalized = normalizeTypeSpacing(javaType);
	if (!normalized) return "any";

	if (normalized === "?" || normalized.startsWith("? super ")) return "unknown";
	if (normalized.startsWith("? extends ")) return javaTypeToTs(normalized.slice(10));
	if (normalized.endsWith("[]")) return javaTypeToTs(normalized.slice(0, -2)) + "[]";

	const generic = /^([\w.$]+)<(.+)>$/.exec(normalized);
	if (generic) {
		const base = generic[1].split(".").pop()!;
		const args = splitGenericArgs(generic[2]).map(javaTypeToTs);
		if (args.length === 1 && ["List", "ArrayList", "LinkedList", "Collection", "Iterable"].includes(base)) {
			return args[0] + "[]";
		}
		if (args.length === 1 && ["Set", "HashSet", "LinkedHashSet"].includes(base)) return "Set<" + args[0] + ">";
		if (args.length === 2 && ["Map", "HashMap", "LinkedHashMap", "ConcurrentHashMap"].includes(base)) {
			const name = ["string", "number", "any"].includes(args[0]) ? "Record" : "Map";
			return name + "<" + args.join(", ") + ">";
		}
		return mapSimpleType(base) + "<" + args.join(", ") + ">";
	}

	const base = normalized.split(".").pop()!;
	return mapSimpleType(base);
}

function splitGenericArgs(inner: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let current = "";
	for (const ch of inner) {
		if (ch === "<") depth++;
		if (ch === ">" && depth > 0) depth--;
		if (ch === "," && depth === 0) {
			parts.push(current.trim());
			current = "";
			continue;
		}
		current += ch;
	}
	if (current.trim()) parts.push(current.trim());
	return parts;
}

function extractModifiers(node: CstNode, modifierKey: string): string[] {
	const mods: string[] = [];
	for (const mod of findAll(node, modifierKey)) {
		const text = tokensToText(collectTokenImages(mod));
		if (text.includes("public")) mods.push("public");
		if (text.includes("protected")) mods.push("protected");
		if (text.includes("private")) mods.push("private");
		if (text.includes("static")) mods.push("static");
		if (text.includes("final")) mods.push("readonly");
		if (text.includes("abstract")) mods.push("abstract");
	}
	return [...new Set(mods)];
}

function formatModifiers(mods: string[]): string {
	if (!mods.length) return "";
	return mods.join(" ") + " ";
}

function extractJavaType(node: CstNode | undefined): string {
	if (!node) return "any";
	return tokensToText(collectTokenImages(node));
}

function convertMethodParams(paramText: string): string {
	const inner = paramText.replace(/^\(/, "").replace(/\)$/, "").trim();
	if (!inner) return "()";
	const params = splitParams(inner);
	const tsParams = params.map((p) => {
		const cleaned = p.trim();
		if (!cleaned) return "";
		// final String name / String... args / @Nullable int id
		const withoutAnnotations = cleaned.replace(/@\w+(?:\([^)]*\))?\s*/g, "");
		const parts = withoutAnnotations.split(/\s+/);
		if (parts.length < 2) return `${parts[0]}: any`;
		const typeParts = parts.slice(0, -1);
		const name = parts[parts.length - 1].replace(/\.\.\.$/, "");
		const javaType = typeParts.join(" ");
		const tsType = javaType.endsWith("...")
			? `${javaTypeToTs(javaType.replace(/\.\.\.$/, ""))}[]`
			: javaTypeToTs(javaType);
		return `${name}: ${tsType}`;
	});
	return `(${tsParams.filter(Boolean).join(", ")})`;
}

function splitParams(inner: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let current = "";
	for (const ch of inner) {
		if (ch === "<") depth++;
		if (ch === ">" && depth > 0) depth--;
		if (ch === "(") depth++;
		if (ch === ")" && depth > 0) depth--;
		if (ch === "," && depth === 0) {
			parts.push(current.trim());
			current = "";
			continue;
		}
		current += ch;
	}
	if (current.trim()) parts.push(current.trim());
	return parts;
}

function formatInterfaceFieldModifiers(mods: string[]): string {
	const kept = mods.filter((m) => m === "readonly");
	return kept.length ? kept.join(" ") + " " : "";
}

function isStaticMember(mods: string[]): boolean {
	return mods.includes("static");
}

function convertFieldForInterface(fieldDecl: CstNode): string[] {
	const mods = extractModifiers(fieldDecl, "fieldModifier");
	if (isStaticMember(mods)) return [];
	const typeNode =
		findFirst(fieldDecl, "unannType") ??
		findFirst(fieldDecl, "unannReferenceType") ??
		findFirst(fieldDecl, "unannClassType");
	const javaType = extractJavaType(typeNode);
	const tsType = javaTypeToTs(javaType);
	const names: string[] = [];
	for (const vd of findAll(fieldDecl, "variableDeclarator")) {
		const id = findFirst(vd, "variableDeclaratorId");
		if (id) {
			const tokens = collectTokenImages(id);
			const name = tokens.find((t) => /^[a-zA-Z_][\w$]*$/.test(t));
			if (name) names.push(name);
		}
	}
	if (!names.length) {
		const tokens = collectTokenImages(fieldDecl);
		const last = tokens.filter((t) => /^[a-zA-Z_][\w$]*$/.test(t)).pop();
		if (last) names.push(last);
	}
	return names.map((n) => `${formatInterfaceFieldModifiers(mods)}${n}: ${tsType};`);
}

function convertFormalParameters(declarator: CstNode | undefined): string {
	if (!declarator) return "()";
	const params: string[] = [];
	for (const fp of findAll(declarator, "formalParameter")) {
		const typeNode =
			findFirst(fp, "unannType") ??
			findFirst(fp, "unannPrimitiveType") ??
			findFirst(fp, "unannReferenceType");
		const id = findFirst(fp, "variableDeclaratorId");
		const javaType = extractJavaType(typeNode ?? fp);
		const idTokens = id ? collectTokenImages(id) : [];
		const name = idTokens.find((t) => /^[a-zA-Z_][\w$]*$/.test(t)) ?? "arg";
		const isVarargs = idTokens.includes("...");
		const tsType = isVarargs
			? `${javaTypeToTs(javaType.replace(/\[\]$/, ""))}[]`
			: javaTypeToTs(javaType);
		params.push(`${name}: ${tsType}`);
	}
	if (params.length) return `(${params.join(", ")})`;
	const declTokens = collectTokenImages(declarator);
	const parenIdx = declTokens.indexOf("(");
	return parenIdx >= 0 ? convertMethodParams(declTokens.slice(parenIdx).join("")) : "()";
}

function convertMethodHeader(header: CstNode, mods: string[]): string | null {
	const result = findFirst(header, "result");
	const declarator = findFirst(header, "methodDeclarator");
	if (!declarator) return null;

	const returnType = result ? javaTypeToTs(extractJavaType(result)) : "void";
	const declTokens = collectTokenImages(declarator);
	const parenIdx = declTokens.indexOf("(");
	const methodName =
		parenIdx > 0 ? declTokens.slice(0, parenIdx).join("").trim() : declTokens[0] ?? "";
	if (!methodName) return null;
	const params = convertFormalParameters(declarator);
	return `${formatModifiers(mods)}${methodName}${extractTypeParams(header)}${params}: ${returnType};`;
}

function extractTypeName(decl: CstNode): string {
	const id = findFirst(decl, "typeIdentifier");
	if (id) {
		const tokens = collectTokenImages(id);
		return tokens[tokens.length - 1] ?? "Anonymous";
	}
	return "Anonymous";
}

function extractTypeParams(decl: CstNode): string {
	// Only direct parameters belong to this declaration, not nested methods.
	const declaration = decl.children.normalClassDeclaration?.[0] ?? decl.children.normalInterfaceDeclaration?.[0] ?? decl;
	if (!isCstNode(declaration)) return "";
	const owner: CstNode = declaration;
	const tp = owner.children.typeParameters?.[0];
	if (!tp || !isCstNode(tp)) return "";
	const params = findAll(tp, "typeParameter").map(param => {
		const name = extractTypeName(param);
		const bound = findFirst(param, "typeBound");
		if (!bound) return name;
		const types = normalizeTypeSpacing(tokensToText(collectTokenImages(bound).slice(1))).split("&");
		return name + " extends " + types.map(javaTypeToTs).join(" & ");
	});
	return "<" + params.join(", ") + ">";
}

function splitTopLevelComma(text: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let current = "";
	for (const ch of text) {
		if (ch === "<") depth++;
		if (ch === ">" && depth > 0) depth--;
		if (ch === "," && depth === 0) {
			parts.push(current.trim());
			current = "";
			continue;
		}
		current += ch;
	}
	if (current.trim()) parts.push(current.trim());
	return parts;
}

/** 去掉泛型参数，用于 super type 是否在批次内存在 */
function superTypeBaseName(ref: string): string {
	return normalizeTypeSpacing(ref).replace(/<[\s\S]*>$/, "").trim();
}

function parseSuperTypeList(node: CstNode | undefined): string[] {
	if (!node) return [];
	const tokens = collectTokenImages(node).filter((t) => t !== "extends" && t !== "implements");
	const text = normalizeTypeSpacing(tokensToText(tokens));
	return splitTopLevelComma(text).filter(Boolean);
}

function extractSuperTypeLists(decl: CstNode): {classExtends: string[]; implements: string[]; interfaceExtends: string[]} {
	return {
		classExtends: parseSuperTypeList(findFirst(decl, "classExtends")),
		implements: parseSuperTypeList(findFirst(decl, "classImplements")),
		interfaceExtends: parseSuperTypeList(findFirst(decl, "interfaceExtends"))
	};
}

export class BatchTypeRegistry {
	private readonly qualified = new Set<string>();
	private readonly bySimpleName = new Map<string, Set<string>>();

	add(packageName: string | null, name: string): void {
		const qualifiedName = packageName ? `${packageName}.${name}` : name;
		this.qualified.add(qualifiedName);
		if (!packageName) this.qualified.add(name);
		const bucket = this.bySimpleName.get(name) ?? new Set<string>();
		bucket.add(qualifiedName);
		this.bySimpleName.set(name, bucket);
	}

	exists(ref: string, contextPackage: string | null): boolean {
		const base = superTypeBaseName(ref);
		if (!base) return false;

		if (base.includes(".")) {
			return this.qualified.has(base);
		}

		if (contextPackage && this.qualified.has(`${contextPackage}.${base}`)) {
			return true;
		}

		const matches = this.bySimpleName.get(base);
		if (!matches?.size) return false;
		if (matches.size === 1) return true;
		return matches.has(base);
	}
}

function filterSuperTypes(refs: string[], packageName: string | null, registry: BatchTypeRegistry): string {
	return refs
		.filter((ref) => registry.exists(ref, packageName))
		.map(ref => {
			const base = superTypeBaseName(ref);
			return base.slice(0, base.lastIndexOf(".") + 1) + javaTypeToTs(ref);
		})
		.join(", ");
}

function convertClassBodyFields(body: CstNode): string[] {
	const lines: string[] = [];
	for (const member of findAll(body, "classBodyDeclaration")) {
		const field = findFirst(member, "fieldDeclaration");
		if (field) lines.push(...convertFieldForInterface(field));
	}
	return lines;
}

function convertField(fieldDecl: CstNode): string[] {
	const mods = extractModifiers(fieldDecl, "fieldModifier");
	const typeNode =
		findFirst(fieldDecl, "unannType") ??
		findFirst(fieldDecl, "unannReferenceType") ??
		findFirst(fieldDecl, "unannClassType");
	const javaType = extractJavaType(typeNode);
	const tsType = javaTypeToTs(javaType);
	const names: string[] = [];
	for (const vd of findAll(fieldDecl, "variableDeclarator")) {
		const id = findFirst(vd, "variableDeclaratorId");
		if (id) {
			const tokens = collectTokenImages(id);
			const name = tokens.find((t) => /^[a-zA-Z_][\w$]*$/.test(t));
			if (name) names.push(name);
		}
	}
	if (!names.length) {
		const tokens = collectTokenImages(fieldDecl);
		const last = tokens.filter((t) => /^[a-zA-Z_][\w$]*$/.test(t)).pop();
		if (last) names.push(last);
	}
	return names.map((n) => `${formatModifiers(mods)}${n}: ${tsType};`);
}

function mergeInterfaceExtends(extendsPart: string, implementsPart: string): string {
	return [extendsPart, implementsPart].filter(Boolean).join(", ");
}

function convertClass(decl: CstNode, packageName: string | null, registry: BatchTypeRegistry): string {
	const name = extractTypeName(decl);
	const typeParams = extractTypeParams(decl);
	const supers = extractSuperTypeLists(decl);
	const extendsClause = mergeInterfaceExtends(
		filterSuperTypes(supers.classExtends, packageName, registry),
		filterSuperTypes(supers.implements, packageName, registry)
	);
	const body = findFirst(decl, "classBody");
	const members = body ? convertClassBodyFields(body) : [];
	const head = [`export interface ${name}${typeParams}`, extendsClause ? `extends ${extendsClause}` : ""]
		.filter(Boolean)
		.join(" ");
	return `${head} {\n${members.map((l) => `  ${l}`).join("\n")}\n}`;
}

function convertInterface(decl: CstNode, packageName: string | null, registry: BatchTypeRegistry): string {
	const name = extractTypeName(decl);
	const typeParams = extractTypeParams(decl);
	const supers = extractSuperTypeLists(decl);
	const extendsPart = filterSuperTypes(supers.interfaceExtends, packageName, registry);
	const body = findFirst(decl, "interfaceBody");
	const lines: string[] = [];
	if (body) {
		for (const member of findAll(body, "interfaceMemberDeclaration")) {
			const ifaceMethod = findFirst(member, "interfaceMethodDeclaration");
			if (ifaceMethod) {
				const mods = extractModifiers(ifaceMethod, "interfaceMethodModifier");
				const header = findFirst(ifaceMethod, "methodHeader");
				if (header) {
					const line = convertMethodHeader(header, mods);
					if (line) lines.push(line);
				}
				continue;
			}
			const field = findFirst(member, "constantDeclaration");
			if (field) {
				lines.push(...convertField(field));
			}
		}
	}
	const head = [`export interface ${name}${typeParams}`, extendsPart ? `extends ${extendsPart}` : ""]
		.filter(Boolean)
		.join(" ");
	return `${head} {\n${lines.map((l) => `  ${l}`).join("\n")}\n}`;
}

function convertEnum(decl: CstNode): string {
	const name = extractTypeName(decl);
	const body = findFirst(decl, "enumBody");
	const constants: string[] = [];
	if (body) {
		for (const c of findAll(body, "enumConstant")) {
			const tokens = collectTokenImages(c);
			const id = tokens.find((t) => /^[A-Z_][\w$]*$/.test(t));
			if (id) constants.push(id);
		}
	}
	const members = constants.length ? constants.join(",\n  ") : "";
	return `export enum ${name} {\n  ${members}\n}`;
}

function parsePackage(cst: CstNode): string | null {
	const pkg = findFirst(cst, "packageDeclaration");
	if (!pkg) return null;
	const tokens = collectTokenImages(pkg).filter(
		(t) => t !== "package" && t !== ";" && t !== "."
	);
	return tokens.join(".") || null;
}

function getTopLevelTypeDeclarations(cst: CstNode): CstNode[] {
	const unit = findFirst(cst, "ordinaryCompilationUnit");
	const list = unit?.children?.typeDeclaration;
	return Array.isArray(list) ? (list as CstNode[]) : [];
}

type ParsedKind = "class" | "interface" | "enum" | "record";

interface ParsedType {
	kind: ParsedKind;
	name: string;
	decl: CstNode;
}

function collectParsedTypes(cst: CstNode): ParsedType[] {
	const types: ParsedType[] = [];
	for (const td of getTopLevelTypeDeclarations(cst)) {
		const enumDecl = findFirst(td, "enumDeclaration");
		if (enumDecl) {
			types.push({kind: "enum", name: extractTypeName(enumDecl), decl: enumDecl});
			continue;
		}
		const iface = findFirst(td, "interfaceDeclaration");
		if (iface) {
			types.push({kind: "interface", name: extractTypeName(iface), decl: iface});
			continue;
		}
		const recordDecl = findFirst(td, "recordDeclaration");
		if (recordDecl) {
			types.push({kind: "record", name: extractTypeName(recordDecl), decl: recordDecl});
			continue;
		}
		const classDecl = findFirst(td, "classDeclaration");
		if (classDecl && findFirst(classDecl, "normalClassDeclaration")) {
			types.push({kind: "class", name: extractTypeName(classDecl), decl: classDecl});
		}
	}
	return types;
}

function emitParsedType(parsed: ParsedType, packageName: string | null, registry: BatchTypeRegistry): string {
	switch (parsed.kind) {
		case "enum":
			return convertEnum(parsed.decl);
		case "interface":
			return convertInterface(parsed.decl, packageName, registry);
		case "record": {
			const body = findFirst(parsed.decl, "classBody");
			const members = body ? convertClassBodyFields(body) : [];
			return `export interface ${parsed.name} {\n${members.map((l) => `  ${l}`).join("\n")}\n}`;
		}
		case "class":
			return convertClass(parsed.decl, packageName, registry);
	}
}

function parseCompilationUnit(source: string): {packageName: string | null; types: ParsedType[]} {
	const cst = parse(source) as CstNode;
	return {
		packageName: parsePackage(cst),
		types: collectParsedTypes(cst)
	};
}

function wrapNamespace(packageName: string, blocks: string[]): string {
	const inner = blocks.map((b) => b.split("\n").map((l) => (l ? `  ${l}` : l)).join("\n")).join("\n\n");
	return `declare namespace ${packageName} {\n${inner}\n}`;
}

export function javaSourcesToDts(sources: JavaSourceInput[]): JavaToDtsResult {
	const errors: JavaToDtsError[] = [];
	const header = "// Generated by super-toolbox — Java → TypeScript declarations (.d.ts)\n";

	const parsedUnits: {packageName: string | null; types: ParsedType[]}[] = [];

	for (const src of sources) {
		const content = src.content?.trim();
		if (!content) continue;
		try {
			const unit = parseCompilationUnit(content);
			if (!unit.types.length) {
				errors.push({
					name: src.name,
					message: "未找到 class / interface / enum 声明"
				});
				continue;
			}
			parsedUnits.push(unit);
		} catch (e) {
			errors.push({
				name: src.name,
				message: e instanceof Error ? e.message : String(e)
			});
		}
	}

	const registry = new BatchTypeRegistry();
	for (const unit of parsedUnits) {
		for (const t of unit.types) {
			registry.add(unit.packageName, t.name);
		}
	}

	const byPackage = new Map<string | null, string[]>();
	for (const unit of parsedUnits) {
		const list = byPackage.get(unit.packageName) ?? [];
		for (const t of unit.types) {
			list.push(emitParsedType(t, unit.packageName, registry));
		}
		byPackage.set(unit.packageName, list);
	}

	const sections: string[] = [];
	for (const [pkg, blocks] of byPackage) {
		if (!blocks.length) continue;
		if (pkg) sections.push(wrapNamespace(pkg, blocks));
		else sections.push(blocks.join("\n\n"));
	}

	const dts = sections.length ? header + sections.join("\n\n") : header + "// (无输出)\n";
	return {dts, errors};
}
