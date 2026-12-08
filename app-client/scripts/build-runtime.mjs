import {execFileSync} from "node:child_process";
import {cp, mkdtemp, rename, rm} from "node:fs/promises";
import {createRequire} from "node:module";
import path from "node:path";
import {fileURLToPath} from "node:url";

const appDir = fileURLToPath(new URL("../", import.meta.url));
const rootDir = path.resolve(appDir, "..");
const runtime = path.join(appDir, "runtime");
const require = createRequire(import.meta.url);
const staging = await mkdtemp(path.join(appDir, ".runtime-"));
try {
	execFileSync(process.execPath, [
		require.resolve("typescript/bin/tsc"), "--project", path.join(rootDir, "tsconfig.json"),
		"--outDir", staging, "--declaration", "false"
	], {cwd: rootDir, stdio: "inherit"});
	const serverSource = path.join(rootDir, "server/src");
	const serverRuntime = path.join(staging, "server/src");
	const webDist = path.join(serverSource, "assets/html/dist");
	const optionalFonts = path.join(serverSource, "assets/fonts");
	await cp(path.join(serverSource, "assets"), path.join(serverRuntime, "assets"), {
		recursive: true,
		filter: (file) => file !== webDist && file !== optionalFonts && path.basename(file) !== ".DS_Store"
	});
	await cp(path.join(serverSource, "mcp/logWorker.mjs"), path.join(serverRuntime, "mcp/logWorker.mjs"));
	await rm(runtime, {recursive: true, force: true});
	await rename(staging, runtime);
} finally {
	await rm(staging, {recursive: true, force: true});
}
