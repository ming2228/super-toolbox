import {sharedCredentials} from "./connectionShares.js";
import {nextSnowflakeId} from "./snowflake.js";
import {vaultDecrypt, vaultEncrypt} from "../../storage/native.js";
import {getVaultDb, unixNow} from "./vaultDb.js";
import {requireVaultUnlocked, resolveActiveKeyMaterial} from "./vaultService.js";

export type CosCustomDomainMap = Record<string, Array<{name: string; type: string}>>;

export type CosAccountPublic = {
	id: string;
	name: string;
	customDomain: CosCustomDomainMap;
	updateAt: number;
};

export type CosAccountInput = {
	name: string;
	secretId?: string;
	secretKey?: string;
	customDomain?: CosCustomDomainMap;
};

type CosAccountRow = {
	id: string;
	update_at: number;
	name: string;
	secret_id_enc: string;
	secret_key_enc: string;
	custom_domain: string;
};

function validationError(message: string): Error {
	return Object.assign(new Error(message), {statusCode: 400});
}

function normalizeCustomDomain(input?: CosCustomDomainMap): CosCustomDomainMap {
	if (input === undefined) {
		return {};
	}
	if (typeof input !== "object" || input === null || Array.isArray(input)) {
		throw validationError("customDomain 格式无效");
	}
	for (const [bucket, rules] of Object.entries(input)) {
		if (typeof bucket !== "string" || !bucket.trim()) {
			throw validationError("customDomain 桶名无效");
		}
		if (!Array.isArray(rules)) {
			throw validationError("customDomain 格式无效");
		}
		for (const rule of rules) {
			if (typeof rule !== "object" || rule === null || Array.isArray(rule)) {
				throw validationError("customDomain 格式无效");
			}
			if (typeof rule.name !== "string" || typeof rule.type !== "string") {
				throw validationError("customDomain 格式无效");
			}
		}
	}
	return input;
}

function parseCustomDomain(json: string): CosCustomDomainMap {
	try {
		const parsed = JSON.parse(json) as unknown;
		return normalizeCustomDomain(parsed as CosCustomDomainMap);
	} catch {
		throw validationError("customDomain 格式无效");
	}
}

function serializeCustomDomain(map: CosCustomDomainMap): string {
	return JSON.stringify(normalizeCustomDomain(map));
}

function rowToPublic(row: CosAccountRow): CosAccountPublic {
	return {
		id: row.id,
		name: row.name,
		customDomain: parseCustomDomain(row.custom_domain),
		updateAt: row.update_at
	};
}

function getRow(id: string): CosAccountRow | null {
	return getVaultDb()
		.prepare(`SELECT * FROM cos_account WHERE id = ?`)
		.get(id) as CosAccountRow | undefined ?? null;
}

function assertUniqueName(name: string, excludeId?: string): void {
	const row = excludeId
		? (getVaultDb()
				.prepare(`SELECT id FROM cos_account WHERE name = ? AND id != ?`)
				.get(name.trim(), excludeId) as {id: string} | undefined)
		: (getVaultDb()
				.prepare(`SELECT id FROM cos_account WHERE name = ?`)
				.get(name.trim()) as {id: string} | undefined);
	if (row) {
		throw validationError("连接名称已存在");
	}
}

function decryptCredential(enc: string): string {
	return vaultDecrypt(enc, resolveActiveKeyMaterial());
}

function assertCreateSecrets(secretId?: string, secretKey?: string): {secretId: string; secretKey: string} {
	const idPlain = secretId?.trim() ?? "";
	const keyPlain = secretKey ?? "";
	if (!idPlain || !keyPlain) {
		throw validationError("SecretId 与 SecretKey 不能为空");
	}
	return {secretId: idPlain, secretKey: keyPlain};
}

export function listCosAccounts(): CosAccountPublic[] {
	const rows = getVaultDb()
		.prepare(`SELECT * FROM cos_account ORDER BY name`)
		.all() as CosAccountRow[];
	return rows.map(rowToPublic);
}

export function createCosAccount(input: CosAccountInput): CosAccountPublic {
	requireVaultUnlocked();
	assertUniqueName(input.name);

	const {secretId, secretKey} = assertCreateSecrets(input.secretId, input.secretKey);
	const customDomain = normalizeCustomDomain(input.customDomain);
	const keyMaterial = resolveActiveKeyMaterial();
	const now = unixNow();
	const id = nextSnowflakeId();

	getVaultDb()
		.prepare(
			`INSERT INTO cos_account (
				id, update_at, name, secret_id_enc, secret_key_enc, custom_domain
			) VALUES (?, ?, ?, ?, ?, ?)`
		)
		.run(
			id,
			now,
			input.name.trim(),
			vaultEncrypt(secretId, keyMaterial),
			vaultEncrypt(secretKey, keyMaterial),
			serializeCustomDomain(customDomain)
		);

	return rowToPublic(getRow(id)!);
}

export function updateCosAccount(id: string, input: CosAccountInput): CosAccountPublic {
	requireVaultUnlocked();
	const existing = getRow(id);
	if (!existing) {
		throw Object.assign(new Error("连接不存在"), {statusCode: 404});
	}
	assertUniqueName(input.name, id);

	let secretIdPlain: string;
	if (input.secretId !== undefined && input.secretId.trim() !== "") {
		secretIdPlain = input.secretId.trim();
	} else {
		secretIdPlain = decryptCredential(existing.secret_id_enc);
	}

	let secretKeyPlain: string;
	if (input.secretKey !== undefined && input.secretKey !== "") {
		secretKeyPlain = input.secretKey;
	} else {
		secretKeyPlain = decryptCredential(existing.secret_key_enc);
	}

	const customDomain =
		input.customDomain !== undefined
			? normalizeCustomDomain(input.customDomain)
			: parseCustomDomain(existing.custom_domain);

	const keyMaterial = resolveActiveKeyMaterial();
	const now = unixNow();

	getVaultDb()
		.prepare(
			`UPDATE cos_account SET
				update_at = ?, name = ?, secret_id_enc = ?, secret_key_enc = ?, custom_domain = ?
			WHERE id = ?`
		)
		.run(
			now,
			input.name.trim(),
			vaultEncrypt(secretIdPlain, keyMaterial),
			vaultEncrypt(secretKeyPlain, keyMaterial),
			serializeCustomDomain(customDomain),
			id
		);

	return rowToPublic(getRow(id)!);
}

export function deleteCosAccount(id: string): void {
	requireVaultUnlocked();
	const result = getVaultDb().prepare(`DELETE FROM cos_account WHERE id = ?`).run(id);
	if (result.changes === 0) {
		throw Object.assign(new Error("连接不存在"), {statusCode: 404});
	}
}

export function getCosAccountSecrets(id: string): {
	secretId: string;
	secretKey: string;
	customDomain: CosCustomDomainMap;
} {
	requireVaultUnlocked();
	const shared = sharedCredentials("cos", id);
	if (shared) return shared;
	const row = getRow(id);
	if (!row) {
		throw Object.assign(new Error("连接不存在"), {statusCode: 404});
	}
	return {
		secretId: decryptCredential(row.secret_id_enc),
		secretKey: decryptCredential(row.secret_key_enc),
		customDomain: parseCustomDomain(row.custom_domain)
	};
}

export function reencryptAllCosAccounts(fromKey: string, toKey: string): void {
	const database = getVaultDb();
	const reencrypt = database.transaction(() => {
		const rows = database.prepare(`SELECT * FROM cos_account ORDER BY id`).all() as CosAccountRow[];
		const now = unixNow();
		const update = database.prepare(
			`UPDATE cos_account SET secret_id_enc = ?, secret_key_enc = ?, update_at = ? WHERE id = ?`
		);
		for (const row of rows) {
			const secretIdPlain = vaultDecrypt(row.secret_id_enc, fromKey);
			const secretKeyPlain = vaultDecrypt(row.secret_key_enc, fromKey);
			update.run(
				vaultEncrypt(secretIdPlain, toKey),
				vaultEncrypt(secretKeyPlain, toKey),
				now,
				row.id
			);
		}
	});
	reencrypt();
}

export function deleteAllCosAccounts(): void {
	getVaultDb().prepare(`DELETE FROM cos_account`).run();
}
