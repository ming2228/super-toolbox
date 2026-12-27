import {fileURLToPath} from "node:url";
import {buildSync} from "esbuild";

// Node tests and Vite compile exactly the same installer. Only the resulting
// self-contained JavaScript string goes into the worker and the QuickJS realm.
export function precisionBundle(sharedDir = fileURLToPath(new URL("../../../../shared/", import.meta.url))) {
	return buildSync({
		stdin: {
			contents: 'import {installPrecision} from "./precision.ts"; import dayjs from "dayjs"; installPrecision(); globalThis.dayjs = dayjs;',
			resolveDir: sharedDir
		},
		// Library internals still need the original string/key encoder after
		// installation, even if the user later replaces globalThis.JSON.
		banner: {js: "((JSON) => {"},
		footer: {js: "})({parse: JSON.parse, stringify: JSON.stringify});"},
		bundle: true,
		write: false,
		platform: "browser",
		format: "iife",
		target: "es2022",
		minify: true
	}).outputFiles[0].text;
}
