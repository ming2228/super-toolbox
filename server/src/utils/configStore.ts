import fs from "fs";
import path from "path";
import crypto from "crypto";
import {fileURLToPath} from "url";
import type {
	ConfigFile,
	RedisConnectionInput,
	RedisConnectionPublic,
	RedisConnectionStored
} from "../types/config.js";
import {
	decryptText,
	encryptText,
	generateSalt,
	getEnvEncryptionKey,
	hashMasterPassword,
	verifyMasterPassword
} from "./cryptoHelper.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.CONFIG_STORE_DIR || path.join(__dirname, "../../data");
const CONFIG_PATH = path.join(DATA_DIR, "configs.json");

const UNLOCK_TTL_MS = 30 * 60 * 1000;

interface UnlockSession {
	expiresAt: number;
	masterPassword: string;
}

const unlockSessions = new Map<string, UnlockSession>();
const unlockAttempts = new Map<string, {count: number; resetAt: number}>();

let runtimeMasterPassword = "";

function defaultConfig(): ConfigFile {
	return {
		version: 1,
		security: {
			masterPasswordEnabled: false,
			masterPasswordSalt: "",
			masterPasswordVerifier: ""
		},
		redis: {connections: []},
		localFiles: {projects: []}
	};
}

function ensureLocalFiles(cfg: ConfigFile): ConfigFile {
	if (!cfg.localFiles || !Array.isArray(cfg.localFiles.projects)) {
		cfg.localFiles = {projects: []};
	}
	return cfg;
}

function ensureDataDir() {
	if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, {recursive: true});
}

export function loadConfigFile(): ConfigFile {
	ensureDataDir();
	if (!fs.existsSync(CONFIG_PATH)) {
		const cfg = defaultConfig();
		fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), "utf8");
		return cfg;
	}
	return ensureLocalFiles(JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as ConfigFile);
}

function saveConfigFile(config: ConfigFile) {
	ensureDataDir();
	fs.writeFileSync(CONFIG_PATH, JSON.stringify(ensureLocalFiles(config), null, 2), "utf8");
}

/** 供 localFiles 等模块原子读写 configs.json */
export function saveConfigFileMutate(mutator: (cfg: ConfigFile) => void) {
	const cfg = loadConfigFile();
	mutator(cfg);
	saveConfigFile(cfg);
}

export function assertEncryptionKeyConfigured() {
	getEnvEncryptionKey();
}

function isMasterPasswordRequired(): boolean {
	return loadConfigFile().security.masterPasswordEnabled;
}

function getMasterPasswordForCrypto(): string {
	if (isMasterPasswordRequired() && !runtimeMasterPassword) {
		throw Object.assign(new Error("请先解锁主密码"), {statusCode: 403});
	}
	return runtimeMasterPassword;
}

export function requireUnlocked() {
	if (isMasterPasswordRequired() && !runtimeMasterPassword) {
		throw Object.assign(new Error("请先解锁主密码"), {statusCode: 403});
	}
}

function normalizeKeyDelimiter(input?: string): string | undefined {
	const d = input?.trim();
	if (!d || d === ":") return undefined;
	if (d.length > 4) throw new Error("Key 分隔符长度不能超过 4");
	return d;
}

function toPublic(conn: RedisConnectionStored): RedisConnectionPublic {
	return {
		id: conn.id,
		name: conn.name,
		host: conn.host,
		port: conn.port,
		db: conn.db,
		username: conn.username,
		hasPassword: Boolean(conn.passwordEnc),
		tls: conn.tls,
		keyDelimiter: conn.keyDelimiter,
		createdAt: conn.createdAt,
		updatedAt: conn.updatedAt
	};
}

export function getConfigStatus() {
	try {
		assertEncryptionKeyConfigured();
	} catch (e) {
		return {
			encryptionConfigured: false,
			masterPasswordEnabled: false,
			unlocked: false,
			connections: [] as RedisConnectionPublic[],
			message: (e as Error).message
		};
	}
	const cfg = loadConfigFile();
	return {
		encryptionConfigured: true,
		masterPasswordEnabled: cfg.security.masterPasswordEnabled,
		unlocked: !cfg.security.masterPasswordEnabled || Boolean(runtimeMasterPassword),
		connections: cfg.redis.connections.map(toPublic),
		message: ""
	};
}

export function setMasterPassword(masterPassword: string, confirmPassword: string) {
	assertEncryptionKeyConfigured();
	if (masterPassword.length < 6) throw new Error("主密码至少 6 位");
	if (masterPassword !== confirmPassword) throw new Error("两次密码不一致");
	const cfg = loadConfigFile();
	const salt = generateSalt();
	const verifier = hashMasterPassword(masterPassword, Buffer.from(salt, "base64"));
	cfg.security = {
		masterPasswordEnabled: true,
		masterPasswordSalt: salt,
		masterPasswordVerifier: verifier
	};
	saveConfigFile(cfg);
	runtimeMasterPassword = masterPassword;
	return {success: true};
}

export function removeMasterPassword(currentPassword: string) {
	const cfg = loadConfigFile();
	if (!cfg.security.masterPasswordEnabled) return {success: true};
	if (!verifyMasterPassword(currentPassword, cfg.security.masterPasswordSalt, cfg.security.masterPasswordVerifier)) {
		throw new Error("主密码错误");
	}
	cfg.security = {masterPasswordEnabled: false, masterPasswordSalt: "", masterPasswordVerifier: ""};
	saveConfigFile(cfg);
	runtimeMasterPassword = "";
	unlockSessions.clear();
	return {success: true};
}

function checkUnlockRateLimit(ip: string) {
	const now = Date.now();
	const entry = unlockAttempts.get(ip) || {count: 0, resetAt: now + 60_000};
	if (now > entry.resetAt) {
		entry.count = 0;
		entry.resetAt = now + 60_000;
	}
	entry.count += 1;
	unlockAttempts.set(ip, entry);
	if (entry.count > 5) {
		throw Object.assign(new Error("解锁尝试过于频繁，请稍后再试"), {statusCode: 429});
	}
}

export function unlockConfig(masterPassword: string, ip = "local") {
	assertEncryptionKeyConfigured();
	const cfg = loadConfigFile();
	if (!cfg.security.masterPasswordEnabled) {
		return {token: "", expiresIn: 0};
	}
	checkUnlockRateLimit(ip);
	if (!verifyMasterPassword(masterPassword, cfg.security.masterPasswordSalt, cfg.security.masterPasswordVerifier)) {
		throw new Error("主密码错误");
	}
	runtimeMasterPassword = masterPassword;
	const token = crypto.randomUUID();
	unlockSessions.set(token, {expiresAt: Date.now() + UNLOCK_TTL_MS, masterPassword});
	return {token, expiresIn: UNLOCK_TTL_MS};
}

export function lockConfig() {
	runtimeMasterPassword = "";
	unlockSessions.clear();
}

export function validateUnlockToken(token: string | undefined): boolean {
	const cfg = loadConfigFile();
	if (!cfg.security.masterPasswordEnabled) return true;
	if (!token) return false;
	const session = unlockSessions.get(token);
	if (!session || Date.now() > session.expiresAt) {
		if (token) unlockSessions.delete(token);
		return false;
	}
	session.expiresAt = Date.now() + UNLOCK_TTL_MS;
	runtimeMasterPassword = session.masterPassword;
	return true;
}

export function ensureAccess(token: string | undefined) {
	const status = getConfigStatus();
	if (!status.encryptionConfigured) {
		throw Object.assign(new Error(status.message), {statusCode: 500});
	}
	if (status.masterPasswordEnabled && !validateUnlockToken(token)) {
		throw Object.assign(new Error("请先解锁主密码"), {statusCode: 403});
	}
	requireUnlocked();
}

export function listRedisConnections(): RedisConnectionPublic[] {
	requireUnlocked();
	return loadConfigFile().redis.connections.map(toPublic);
}

export function createRedisConnection(input: RedisConnectionInput): RedisConnectionPublic {
	requireUnlocked();
	assertEncryptionKeyConfigured();
	const cfg = loadConfigFile();
	if (cfg.redis.connections.some(c => c.name === input.name)) {
		throw new Error("连接名称已存在");
	}
	const now = new Date().toISOString();
	const stored: RedisConnectionStored = {
		id: crypto.randomUUID(),
		name: input.name.trim(),
		host: input.host.trim(),
		port: input.port || 6379,
		db: input.db ?? 0,
		username: input.username?.trim() || "",
		passwordEnc: encryptText(input.password || "", getMasterPasswordForCrypto()),
		tls: Boolean(input.tls),
		keyDelimiter: normalizeKeyDelimiter(input.keyDelimiter),
		createdAt: now,
		updatedAt: now
	};
	cfg.redis.connections.push(stored);
	saveConfigFile(cfg);
	return toPublic(stored);
}

export function updateRedisConnection(id: string, input: RedisConnectionInput): RedisConnectionPublic {
	requireUnlocked();
	const cfg = loadConfigFile();
	const idx = cfg.redis.connections.findIndex(c => c.id === id);
	if (idx < 0) throw new Error("连接不存在");
	if (cfg.redis.connections.some(c => c.name === input.name && c.id !== id)) {
		throw new Error("连接名称已存在");
	}
	const prev = cfg.redis.connections[idx];
	prev.name = input.name.trim();
	prev.host = input.host.trim();
	prev.port = input.port || 6379;
	prev.db = input.db ?? 0;
	prev.username = input.username?.trim() || "";
	if (input.password) {
		prev.passwordEnc = encryptText(input.password, getMasterPasswordForCrypto());
	}
	prev.tls = Boolean(input.tls);
	const nextDelimiter = normalizeKeyDelimiter(input.keyDelimiter);
	if (nextDelimiter) prev.keyDelimiter = nextDelimiter;
	else delete prev.keyDelimiter;
	prev.updatedAt = new Date().toISOString();
	saveConfigFile(cfg);
	return toPublic(prev);
}

export function deleteRedisConnection(id: string) {
	requireUnlocked();
	const cfg = loadConfigFile();
	cfg.redis.connections = cfg.redis.connections.filter(c => c.id !== id);
	saveConfigFile(cfg);
}

export function getRedisConnectionPassword(id: string): string {
	const mp = getMasterPasswordForCrypto();
	const cfg = loadConfigFile();
	const conn = cfg.redis.connections.find(c => c.id === id);
	if (!conn) throw new Error("连接不存在");
	return decryptText(conn.passwordEnc, mp);
}

export function getRedisConnectionConfig(id: string) {
	requireUnlocked();
	const cfg = loadConfigFile();
	const conn = cfg.redis.connections.find(c => c.id === id);
	if (!conn) throw new Error("连接不存在");
	return {
		...conn,
		password: getRedisConnectionPassword(id)
	};
}
