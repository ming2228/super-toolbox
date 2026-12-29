import {loadParser, serve} from "./runtime.ts";
import type {JavaSourcePayload, JavaToDtsResponse} from "../http/codeConvert.ts";
import url from "../../parser/java.wasm?url";

const parser = loadParser(url);
serve<JavaSourcePayload[]>(async sources => {
	const native = (await parser)?.<JavaToDtsResponse>({sources});
	if (native) return native;
	// Unsupported syntax stays on the device, even if WASM is disabled.
	const {javaSourcesToDts} = await import("../../../rust-server/scripts/core/utils/javaToDts.ts");
	return javaSourcesToDts(sources);
});
