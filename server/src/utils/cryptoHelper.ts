import crypto from "crypto";

const SCRYPT_OPTIONS = {N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024};
const FILE_SALT = "node-tools-config-v1";

export function getEnvEncryptionKey(): string {
	const key = process.env.CONFIG_ENCRYPTION_KEY || "";
	if (!key || key.length < 16) {
		throw new Error("CONFIG_ENCRYPTION_KEY 未配置或长度不足（至少 16 字符）");
	}
	return key;
}

export function deriveKey(salt: string, masterPassword: string): Buffer {
	const envKey = getEnvEncryptionKey();
	const input = `${envKey}:${masterPassword || ""}`;
	return crypto.scryptSync(input, salt, 32, SCRYPT_OPTIONS);
}

export function encryptText(plaintext: string, masterPassword: string): string {
	if (!plaintext) return "";
	const key = deriveKey(FILE_SALT, masterPassword);
	const iv = crypto.randomBytes(12);
	const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
	const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
	const tag = cipher.getAuthTag();
	return Buffer.concat([iv, tag, encrypted]).toString("base64");
}

export function decryptText(ciphertext: string, masterPassword: string): string {
	if (!ciphertext) return "";
	const key = deriveKey(FILE_SALT, masterPassword);
	const buf = Buffer.from(ciphertext, "base64");
	const iv = buf.subarray(0, 12);
	const tag = buf.subarray(12, 28);
	const data = buf.subarray(28);
	const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
	decipher.setAuthTag(tag);
	return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

export function hashMasterPassword(masterPassword: string, salt: Buffer): string {
	const envKey = getEnvEncryptionKey();
	const hash = crypto.scryptSync(`${envKey}:${masterPassword}`, salt, 32, SCRYPT_OPTIONS);
	return hash.toString("base64");
}

export function verifyMasterPassword(masterPassword: string, saltB64: string, verifierB64: string): boolean {
	const salt = Buffer.from(saltB64, "base64");
	const expected = hashMasterPassword(masterPassword, salt);
	const expectedBuf = Buffer.from(expected, "base64");
	const actual = Buffer.from(verifierB64, "base64");
	if (expectedBuf.length !== actual.length) return false;
	return crypto.timingSafeEqual(expectedBuf, actual);
}

export function generateSalt(): string {
	return crypto.randomBytes(16).toString("base64");
}
