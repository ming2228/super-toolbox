import {randomId} from "../../utils/randomId.ts";
import type {HttpBodyMode, HttpFormItem} from "../../http/httpClient.ts";

export function emptyFormItem(): HttpFormItem {
	return {id: randomId(), key: "", value: "", enabled: true, kind: "text"};
}

export function formItemsAfterBodyModeChange(
	nextMode: HttpBodyMode,
	items: HttpFormItem[]
): HttpFormItem[] {
	if (nextMode === "urlencoded") {
		return items.map((row) =>
			row.kind === "file" ? {...row, kind: "text", value: ""} : row
		);
	}
	return items;
}
