import fs from "fs";
import path from "path";
import {fileURLToPath} from "url";
import type {ConfigFile} from "../types/config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_DIR = path.join(__dirname, "../../data");
type StoredConfigFile = ConfigFile & {redis?: unknown; security?: unknown};

function getDataDir() {
	return process.env.CONFIG_STORE_DIR || DEFAULT_DATA_DIR;
}

function getConfigPath() {
	return path.join(getDataDir(), "configs.json");
}

function defaultConfig(): ConfigFile {
	return {
		version: 1,
		localFiles: {projects: []}
	};
}

function ensureLocalFiles(cfg: ConfigFile): ConfigFile {
	if (!cfg.localFiles) {
		cfg.localFiles = {projects: []};
	} else if (!Array.isArray(cfg.localFiles.projects)) {
		cfg.localFiles.projects = [];
	}
	return cfg;
}

function stripLegacySections(cfg: StoredConfigFile): boolean {
	let changed = false;
	if ("redis" in cfg) {
		delete cfg.redis;
		changed = true;
	}
	if ("security" in cfg) {
		delete cfg.security;
		changed = true;
	}
	return changed;
}

function ensureDataDir() {
	const dataDir = getDataDir();
	if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, {recursive: true});
}

export function loadConfigFile(): ConfigFile {
	ensureDataDir();
	const configPath = getConfigPath();
	if (!fs.existsSync(configPath)) {
		const cfg = defaultConfig();
		fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), "utf8");
		return cfg;
	}
	const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as StoredConfigFile;
	const changed = stripLegacySections(raw);
	const cfg = ensureLocalFiles(raw);
	if (changed) {
		fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), "utf8");
	}
	return cfg;
}

function saveConfigFile(config: ConfigFile) {
	ensureDataDir();
	const cfg = ensureLocalFiles({...config});
	stripLegacySections(cfg);
	fs.writeFileSync(getConfigPath(), JSON.stringify(cfg, null, 2), "utf8");
}

/** 供 localFiles 等模块原子读写 configs.json */
export function saveConfigFileMutate(mutator: (cfg: ConfigFile) => void) {
	const cfg = loadConfigFile();
	mutator(cfg);
	saveConfigFile(cfg);
}
