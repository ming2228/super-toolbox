import path from "node:path";
import {fileURLToPath} from "node:url";
import {defineConfig} from "vite";
import react from "@vitejs/plugin-react";
import {apiProxy} from "./vite.proxy.ts";

const clientDir = path.dirname(fileURLToPath(import.meta.url));
const clientDistDir = path.resolve(clientDir, "../server/src/assets/html/dist");

// https://vite.dev/config/
export default defineConfig({
	plugins: [react()],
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
