import path from "node:path";
import {cp, mkdtemp, rename, rm} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {defineConfig, type Plugin} from "vite";
import react from "@vitejs/plugin-react";
import {apiProxy} from "./vite.proxy.ts";

const clientDir = path.dirname(fileURLToPath(import.meta.url));
const clientDistDir = path.resolve(clientDir, "../server/src/assets/html/dist");
const appClientDir = path.resolve(clientDir, "../app-client");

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
	plugins: [react(), copyDesktopBuild()],
	build: {
		outDir: clientDistDir,
		emptyOutDir: true,
		// 避免与 server /assets/fonts 静态目录冲突
		assetsDir: "bundled"
	},
	server: {
		// 监听所有网卡，便于局域网用本机 IP 访问（复制链接「局域网」）
		host: true,
		proxy: {
			"/imageTools": apiProxy(),
			"/batchDownload": apiProxy(),
			"/redis": apiProxy(),
			"/iconfont": apiProxy(),
			"/json": apiProxy(),
			"/tencentCos": apiProxy(),
			"/codeConvert": apiProxy(),
			"/dbMigrate": apiProxy(),
			"/databaseManager": apiProxy(),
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
			"/git": apiProxy(),
			"/assets/fonts": apiProxy()
		}
	}
});
