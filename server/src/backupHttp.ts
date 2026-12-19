// Run on the original Node.js installation. No server, browser or App login is needed.
import {writeFile, mkdir} from "node:fs/promises";
import {homedir} from "node:os";
import path from "node:path";
import {createInterface} from "node:readline/promises";
import {Writable} from "node:stream";
import {assertShareKey, sealShareInner} from "./utils/dataShareEnvelope.js";
import {buildShareInner} from "./utils/dataShareExport.js";
import {httpBackupSummary} from "./utils/httpClientBackup.js";
import {getSqliteDir} from "./utils/sqlitePath.js";
import {closeVaultDb, getConfigContent, isUserKeyEnabled, openLegacyBackupSource, VAULT_DB_FILENAME} from "./utils/vaultDb.js";
import {unlockUserKey} from "./utils/vaultService.js";
import {clearVaultSession} from "./utils/vaultSession.js";

async function backup() {
	if (!process.stdin.isTTY) throw new Error("请在交互终端中运行，密钥请勿写入命令行");
	const source = path.resolve(process.argv[2] || path.join(getSqliteDir(), VAULT_DB_FILENAME));
	console.log("只读导出", source);
	openLegacyBackupSource(source);
	if (getConfigContent("user_data_key_version") !== null) throw new Error("请使用旧版 Node.js 的 app-store.db");
	const rl = createInterface({
		input: process.stdin, terminal: true,
		output: new Writable({write(_data, _encoding, done) { done(); }}),
	});
	rl.on("SIGINT", () => rl.close());
	async function secret(prompt: string) {
		process.stdout.write(prompt);
		try {
			return await rl.question("");
		} finally {
			process.stdout.write("\n");
		}
	}
	try {
		if (isUserKeyEnabled()) {
			unlockUserKey({key: await secret("旧版 Vault 密钥（输入隐藏）> "), idleTimeout: 10, idleUnit: "minutes"});
		}
		const shareKey = await secret("设置备份分享密钥（至少 6 位，导入时需要）> ");
		assertShareKey(shareKey, await secret("再次输入分享密钥 > "));
		const inner = buildShareInner(["http"]);
		if (!inner.http) throw new Error("未找到 HTTP 客户端数据");
		console.log(httpBackupSummary(inner.http));
		const dir = path.join(homedir(), "Downloads");
		const dest = path.join(dir, "node-tools-http-" + Date.now() + ".ntshare");
		const data = JSON.stringify(sealShareInner(inner, shareKey));
		await mkdir(dir, {recursive: true});
		await writeFile(dest, data, {flag: "wx", mode: 0o600});
		console.log("已保存加密备份", dest);
	} finally {
		rl.close();
	}
}

try {
	await backup();
} catch (error) {
	console.error("导出失败", error instanceof Error ? error.message : "请检查旧版数据和密钥");
	process.exitCode = 1;
} finally {
	clearVaultSession();
	closeVaultDb();
}
