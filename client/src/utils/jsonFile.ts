import {JSON_PREVIEW_INLINE_LIMIT, parseJsonImportAsync} from "./jsonFormatAsync.ts";

export interface JsonEditorFile {
	id: string;
	name: string;
	content: string;
	updatedAt: number;
}

export function parseAndFormatJson(raw: string): string {
	const data = JSON.parse(raw.trim()) as unknown;
	return JSON.stringify(data, null, 2);
}

export function validateJson(raw: string): {ok: true} | {ok: false; error: string} {
	try {
		JSON.parse(raw.trim());
		return {ok: true};
	} catch (e) {
		const error = e instanceof Error ? e.message : String(e);
		return {ok: false, error};
	}
}

export function formatJson(content: string): string {
	return parseAndFormatJson(content);
}

export function minifyJson(content: string): string {
	const data = JSON.parse(content.trim()) as unknown;
	return JSON.stringify(data);
}

export function resolveUniqueFileName(name: string, existingNames: string[]): string {
	if (!existingNames.includes(name)) return name;
	const extMatch = name.match(/(\.json)$/i);
	const ext = extMatch ? extMatch[1] : "";
	const base = ext ? name.slice(0, -ext.length) : name;
	let n = 1;
	while (existingNames.includes(`${base} (${n})${ext}`)) n++;
	return `${base} (${n})${ext}`;
}

export function nextUntitledName(existingNames: string[]): string {
	let n = 1;
	while (existingNames.includes(`untitled-${n}.json`)) n++;
	return `untitled-${n}.json`;
}

export function createNewFile(existingNames: string[]): JsonEditorFile {
	const now = Date.now();
	return {
		id: crypto.randomUUID(),
		name: nextUntitledName(existingNames),
		content: "{}",
		updatedAt: now
	};
}

export function downloadJsonFile(filename: string, content: string): void {
	const blob = new Blob([content], {type: "application/json;charset=utf-8"});
	const url = URL.createObjectURL(blob);
	const anchor = document.createElement("a");
	anchor.href = url;
	anchor.download = filename.toLowerCase().endsWith(".json") ? filename : `${filename}.json`;
	anchor.click();
	URL.revokeObjectURL(url);
}

export function readFileAsText(file: File): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result ?? ""));
		reader.onerror = () => reject(reader.error ?? new Error("读取文件失败"));
		reader.readAsText(file);
	});
}

export async function parseImportJson(raw: string): Promise<string> {
	if (raw.length > JSON_PREVIEW_INLINE_LIMIT) {
		const {content} = await parseJsonImportAsync(raw);
		return content;
	}
	return parseAndFormatJson(raw);
}

export function isLargeJson(content: string): boolean {
	return content.length > JSON_PREVIEW_INLINE_LIMIT;
}
