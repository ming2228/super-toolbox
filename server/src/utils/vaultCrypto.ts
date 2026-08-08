import crypto from "crypto";

export const VAULT_CANARY_PLAIN = "node-tools-key-canary-v1";
const SCRYPT_OPTIONS = {N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024};
const VAULT_SALT = "node-tools-vault-v1";

function deriveVaultKey(keyMaterial: string): Buffer {
	return crypto.scryptSync(keyMaterial, VAULT_SALT, 32, SCRYPT_OPTIONS);
}

export function vaultEncrypt(plaintext: string, keyMaterial: string): string {
	const key = deriveVaultKey(keyMaterial);
	const iv = crypto.randomBytes(12);
	const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
	const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
	const tag = cipher.getAuthTag();
	return Buffer.concat([iv, tag, encrypted]).toString("base64");
}

export function vaultDecrypt(ciphertext: string, keyMaterial: string): string {
	if (!ciphertext) throw new Error("密文为空");
	const key = deriveVaultKey(keyMaterial);
	const buf = Buffer.from(ciphertext, "base64");
	const iv = buf.subarray(0, 12);
	const tag = buf.subarray(12, 28);
	const data = buf.subarray(28);
	const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
	decipher.setAuthTag(tag);
	return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}
