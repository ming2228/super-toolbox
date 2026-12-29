import {gzipSync} from "node:zlib";
import path from "node:path";
import {createHash} from "node:crypto";
import {cp, mkdtemp, readdir, readFile, rename, rm, writeFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {defineConfig, type Plugin} from "vite";
import react from "@vitejs/plugin-react";
import {precisionBundle} from "./src/components/jsonEditor/precisionBundle.mjs";
import {apiProxy} from "./vite.proxy.ts";

const clientDir = path.dirname(fileURLToPath(import.meta.url));
const appClientDir = path.resolve(clientDir, "../app-client");

function quickJSPrecision(): Plugin {
	return {
		name: "quickjs-precision",
		enforce: "pre",
		load(id) {
			if (!id.endsWith("/jsonEditor/precisionBundle.mjs")) return;
			const sharedDir = path.resolve(clientDir, "../shared");
			this.addWatchFile(path.join(sharedDir, "precision.ts"));
			return "export function precisionBundle() { return " + JSON.stringify(precisionBundle(sharedDir)) + "; }";
		}
	};
}

// Keep the original for servers without gzip negotiation. Only lazy parser
// assets get sidecars, leaving unrelated tools and their build cost unchanged.
function compressParsers(): Plugin {
	return {
		name: "compress-parsers",
		apply: "build",
		enforce: "post",
		generateBundle(_, bundle) {
			for (const file of Object.values(bundle)) {
				if (!/\/(?:java|mysql|doc|cos|iconfont)-[\w-]{8}\.wasm$/.test(file.fileName) &&
					!/\/(?:javaToDts|mysqlQueryDiagnostics|quickSql\.worker|docx\.worker|mysql|postgresql|sqlite)-[\w-]{8}\.js$/.test(file.fileName)) continue;
				this.emitFile({type: "asset", fileName: file.fileName + ".gz",
					source: gzipSync(file.type === "asset" ? file.source : file.code)});
			}
		}
	};
}

function copyDesktopBuild(): Plugin {
	return {
		name: "copy-desktop-build",
		apply: "build",
		writeBundle: {
			order: "post",
			sequential: true,
			async handler({dir}) {
				if (!dir) throw new Error("前端打包目录缺失");
				const appDist = path.join(appClientDir, "dist");
				const staging = await mkdtemp(path.join(appClientDir, ".dist-"));
				try {
					await cp(dir, staging, {recursive: true});
					// Hash the finished files, independent of build time and directory order.
					const digest = createHash("sha256");
					const files = await readdir(staging, {recursive: true, withFileTypes: true});
					const names = files.filter(file => file.isFile())
						.map(file => path.relative(staging, path.join(file.parentPath, file.name))).sort();
					for (const name of names) {
						digest.update(name.split(path.sep).join("/")).update("\0");
						digest.update(createHash("sha256").update(await readFile(path.join(staging, name))).digest());
					}
					await writeFile(path.join(staging, "web-build.txt"), digest.digest("hex").slice(0, 16));
					await rm(appDist, {recursive: true, force: true});
					await rename(staging, appDist);
				} finally {
					await rm(staging, {recursive: true, force: true});
				}
			}
		}
	};
}

// https://vite.dev/config/
export default defineConfig({
	plugins: [react(), quickJSPrecision(), compressParsers(), copyDesktopBuild()],
	worker: {format: "es", plugins: () => [quickJSPrecision()]},
	build: {
		// Rust 服务按 /bundled/ 路径识别并缓存带指纹的静态资源
		assetsDir: "bundled"
	},
	server: {
		// 监听所有网卡，便于局域网用本机 IP 访问（复制链接「局域网」）
		host: true,
		proxy: {
			"/accounts": apiProxy(),
			"/projectRunner": apiProxy(),
			"/appDownloads": apiProxy(),
			"/imageTools": apiProxy(),
			"/batchDownload": apiProxy(),
			"/redis": apiProxy(),
			"/iconfont": apiProxy(),
			"/json": apiProxy(),
			"/tencentCos": apiProxy(),
			"/codeConvert": apiProxy(),
			"/dbMigrate": apiProxy(),
			"/databaseManager": {...apiProxy(), ws: true},
			"/localFiles": apiProxy(),
			"/documentViewer": apiProxy(),
			"/vault": apiProxy(),
			"/jsonEditor": apiProxy(),
			"/mindMap": apiProxy(),
			"/quickSql": apiProxy(),
			"/mysqlConn": apiProxy(),
			"/dataShare": apiProxy(),
			"/httpClient": apiProxy(),
			"/mcpSettings": apiProxy(),
			"/serverSettings": apiProxy(),
			"/git": apiProxy(),
			"/ai": apiProxy()
		}
	}
});
