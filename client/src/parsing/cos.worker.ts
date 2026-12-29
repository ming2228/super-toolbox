import {binaryParser, serve} from "./runtime.ts";
import type {ImageConvertConfig} from "../utils/cosImageConvert.ts";
import url from "../../parser/cos.wasm?url";

const parser = binaryParser(url);
serve<{file: File; config: ImageConvertConfig}>(async ({file, config}) => {
	const parse = await parser;
	if (!parse) return null;
	const bytes = parse(new Uint8Array(await file.arrayBuffer()), config);
	return bytes.length ? new Blob([bytes], {type: "image/" + config.format}) : null;
});
