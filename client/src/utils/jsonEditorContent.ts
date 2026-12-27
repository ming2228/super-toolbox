import {formatJsonWhitespace} from "./jsonWhitespace.ts";
import type {MenuItem} from "vanilla-jsoneditor-cn";

export type JsonEditorConversion = "to-json" | "to-string";
export type JsonEditorContentState = {structured: boolean; conversion: JsonEditorConversion | null};

function isStructure(value: unknown): value is Record<string, unknown> | unknown[] {
	return value !== null && typeof value === "object";
}

export function analyzeJsonEditorContent(text: string): JsonEditorContentState {
	try {
		const value: unknown = JSON.parse(text);
		if (isStructure(value)) return {structured: true, conversion: "to-string"};
		if (typeof value === "string" && isStructure(JSON.parse(value))) {
			return {structured: false, conversion: "to-json"};
		}
	} catch {
		// Invalid text or a string that does not contain an object/array stays editable as text.
	}
	return {structured: false, conversion: null};
}

export function convertJsonEditorContent(text: string, conversion: JsonEditorConversion, space: number): string {
	if (analyzeJsonEditorContent(text).conversion !== conversion) {
		throw new Error("当前内容无法执行此转换，请检查是否包含 JSON 对象或数组");
	}
	if (conversion === "to-string") return JSON.stringify(formatJsonWhitespace(text, 0));
	return formatJsonWhitespace(JSON.parse(text) as string, space);
}

export function restrictJsonViewMenu(items: MenuItem[], structured: boolean): MenuItem[] {
	return items.map(item => {
		if (item.type === "button" && item.className?.includes("jse-group-button") &&
			(item.text === "树形视图" || item.text === "表格视图")) {
			return {...item, disabled: Boolean(item.disabled) || !structured};
		}
		return item;
	});
}
