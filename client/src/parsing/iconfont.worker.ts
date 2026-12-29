import {loadParser, serve} from "./runtime.ts";
import url from "../../parser/iconfont.wasm?url";

const parser = loadParser(url);
serve<{files: File[]; options: Record<string, string>}>(async ({files, options}) => {
	const parse = await parser;
	if (!parse) return null;
	if (!files.length || files.length > 2048 || files.reduce((n, f) => n + f.size, 0) > 32 * 1024 * 1024)
		return {code: 400, success: false, message: "图标数量或大小超限"};
	const utf8 = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true});
	const icons = [];
	try {
		for (const file of files) icons.push([file.name, utf8.decode(await file.arrayBuffer())]);
	} catch {
		return {code: 400, success: false, message: "请上传 UTF-8 SVG 文件"};
	}
	return parse([options, icons]);
});
