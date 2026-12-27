import {exactJson} from "../../utils/exactJson.ts";
import {JSON_PREVIEW_INLINE_LIMIT} from "../../utils/jsonFormatAsync.ts";

export type JsonViewerContent = {json: true; text: string} | {json: false};

export function asJsonViewerContent(raw: string): JsonViewerContent {
	const trimmed = raw.trim();
	if (!trimmed) return {json: false};
	try {
		const value = exactJson.parse(trimmed) as unknown;
		if (trimmed.length > JSON_PREVIEW_INLINE_LIMIT) {
			return {json: true, text: trimmed};
		}
		return {json: true, text: exactJson.stringify(value, null, 2)!};
	} catch {
		return {json: false};
	}
}
