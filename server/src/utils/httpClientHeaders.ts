import {validateHeaderName, validateHeaderValue} from "node:http";

function inputError(message: string): Error {
	return Object.assign(new Error(message), {statusCode: 400});
}

/** Preserve header bytes; report invalid input without echoing tokens or cookies. */
export function setRequestHeader(headers: Headers, key: string, value: string): void {
	try {
		validateHeaderName(key);
	} catch {
		throw inputError(`请求头名称 ${JSON.stringify(key)} 无效，请使用合法的 ASCII 名称`);
	}
	let effectiveValue = value;
	try {
		headers.set(key, value);
		effectiveValue = headers.get(key)!;
		validateHeaderValue(key, effectiveValue);
	} catch {
		const unicodeIndex = value.search(/[^\u0000-\u00ff]/);
		const controlIndex = effectiveValue.search(/[\u0000-\u0008\u000a-\u001f\u007f]/);
		const index = unicodeIndex >= 0
			? unicodeIndex
			: controlIndex >= 0 ? value.indexOf(effectiveValue) + controlIndex : -1;
		if (index >= 0) {
			const code = value.codePointAt(index)!.toString(16).toUpperCase().padStart(4, "0");
			const reason = unicodeIndex >= 0 ? "不能直接发送中文或表情" : "不能包含非法控制字符";
			throw inputError(
				`请求头 ${key} 的值第 ${index + 1} 个字符（U+${code}）无效，${reason}。请检查请求头、认证、Cookie 和前置步骤中的变量，确认未把失败响应当作 Token`
			);
		}
		throw inputError(`请求头 ${key} 的值无效，请检查换行等非法字符`);
	}
}
