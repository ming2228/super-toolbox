import {binaryParser, serve} from "./runtime.ts";
import url from "../../parser/doc.wasm?url";

const parser = binaryParser(url);
serve<File>(async file => {
	const parse = await parser;
	if (!parse) return null;
	if (file.size > 32 * 1024 * 1024) return {error: "文档过大"};
	const bytes = parse(new Uint8Array(await file.arrayBuffer()));
	return JSON.parse(new TextDecoder().decode(bytes));
});
