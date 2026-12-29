import {vaultDecrypt, vaultEncrypt} from "../../storage/native.js";
import {
	SHARE_FORMAT,
	SHARE_INNER_VERSION,
	SHARE_KEY_MIN_LEN,
	type ShareEnvelope,
} from "./dataShareTypes.js";

export function assertShareKey(key: string, confirm?: string): void {
	if (typeof key !== "string" || key.length < SHARE_KEY_MIN_LEN) {
		throw Object.assign(new Error(`分享密钥长度不能少于 ${SHARE_KEY_MIN_LEN} 位`), {statusCode: 400});
	}
	if (confirm !== undefined && key !== confirm) {
		throw Object.assign(new Error("两次输入的分享密钥不一致"), {statusCode: 400});
	}
}

export function sealShareInner(inner: unknown, shareKey: string): ShareEnvelope {
	assertShareKey(shareKey);
	return {
		format: SHARE_FORMAT,
		// Older importers silently ignore unknown categories. Refuse those readers for HTTP snapshots.
		innerVersion: inner && typeof inner === "object" && "http" in inner && inner.http ? 2 : SHARE_INNER_VERSION,
		ciphertext: vaultEncrypt(JSON.stringify(inner), shareKey),
	};
}

export function openShareInner(envelope: unknown, shareKey: string): unknown {
	assertShareKey(shareKey);
	if (!envelope || typeof envelope !== "object") {
		throw Object.assign(new Error("文件损坏"), {statusCode: 400});
	}
	const env = envelope as Omit<ShareEnvelope, "format"> & {format: unknown};
	if ((env.format !== SHARE_FORMAT && env.format !== "node-tools-share") || (env.innerVersion !== SHARE_INNER_VERSION && env.innerVersion !== 2) || typeof env.ciphertext !== "string") {
		throw Object.assign(new Error("文件损坏"), {statusCode: 400});
	}
	try {
		return JSON.parse(vaultDecrypt(env.ciphertext, shareKey));
	} catch {
		throw Object.assign(new Error("分享密钥不正确或文件损坏"), {statusCode: 400});
	}
}
