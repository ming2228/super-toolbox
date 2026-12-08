import {build} from "electron-builder";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";

const require = createRequire(import.meta.url);
const dir = process.argv.includes("--dir");

// The local service uses the root project's production dependencies.
await build({
	projectDir: fileURLToPath(new URL("../../", import.meta.url)),
	dir,
	publish: "never",
	config: {
		appId: "local.nodetools.desktop",
		productName: "Node Tools",
		electronVersion: require("electron/package.json").version,
		directories: {output: "app-client/release"},
		extraMetadata: {main: "app-client/main.cjs"},
		files: [
			"app-client/main.cjs",
			"app-client/preload.cjs",
			"app-client/server.cjs",
			"app-client/dist/**/*",
			"app-client/runtime/**/*"
		],
		asar: false,
		npmRebuild: false,
		mac: {target: ["dmg"], identity: "-", hardenedRuntime: false},
		win: {target: ["nsis"]}
	}
});
