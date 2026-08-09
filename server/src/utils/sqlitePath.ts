import fs from "fs";
import path from "path";
import {fileURLToPath} from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 项目根目录（server/src/utils → ../../..） */
export function getProjectRoot(): string {
	return path.join(__dirname, "../../..");
}

/**
 * 本地 sqlite 目录：项目根 `.sqlite/`。
 * 测试可设 SQLITE_DIR；若仅设 CONFIG_STORE_DIR，则用其下的 sqlite/ 做隔离。
 */
export function getSqliteDir(): string {
	if (process.env.SQLITE_DIR) {
		return process.env.SQLITE_DIR;
	}
	if (process.env.CONFIG_STORE_DIR) {
		return path.join(process.env.CONFIG_STORE_DIR, "sqlite");
	}
	return path.join(getProjectRoot(), ".sqlite");
}

/** 确保 `.sqlite/`（或覆盖目录）存在，返回绝对路径 */
export function ensureSqliteDir(): string {
	const dir = getSqliteDir();
	fs.mkdirSync(dir, {recursive: true});
	return dir;
}

/** 若新路径不存在且旧路径存在，则连同 WAL/SHM 一并迁移 */
export function migrateSqliteFileIfNeeded(oldPath: string, newPath: string): void {
	if (fs.existsSync(newPath) || !fs.existsSync(oldPath)) {
		return;
	}
	fs.mkdirSync(path.dirname(newPath), {recursive: true});
	fs.renameSync(oldPath, newPath);
	for (const suffix of ["-wal", "-shm"]) {
		const from = oldPath + suffix;
		if (fs.existsSync(from)) {
			fs.renameSync(from, newPath + suffix);
		}
	}
}
