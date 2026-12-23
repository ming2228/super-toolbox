import type {HttpAuth} from "./httpClientTypes.js";
import {vaultDecrypt, vaultEncrypt} from "../../storage/native.js";
import {requireVaultUnlocked, resolveActiveKeyMaterial} from "./vaultService.js";

type StoredAuth = HttpAuth & {tokenEnc?: string};

function parseAuth(raw: string): StoredAuth {
	try {
		return JSON.parse(raw) ?? {};
	} catch {
		return {};
	}
}

export function isAuthTokenReference(token: string): boolean {
	return /^\{\{\s*[^{}\r\n]+\s*\}\}$/.test(token);
}

/** Preserve variable references; encrypt literal credentials before writing request JSON. */
export function storedAuthJson(auth: HttpAuth): string {
	if (auth.token && !isAuthTokenReference(auth.token)) {
		requireVaultUnlocked();
		const {token, ...rest} = auth;
		return JSON.stringify({...rest, tokenEnc: vaultEncrypt(token, resolveActiveKeyMaterial())});
	}
	return JSON.stringify(auth);
}

export function readStoredHttpAuth(raw: string): HttpAuth {
	const {tokenEnc, ...auth} = parseAuth(raw);
	if (tokenEnc) {
		requireVaultUnlocked();
		auth.token = vaultDecrypt(tokenEnc, resolveActiveKeyMaterial());
	}
	return auth;
}

export function reencryptStoredAuthJson(raw: string, fromKey: string, toKey: string): string {
	const auth = parseAuth(raw);
	if (!auth.tokenEnc) return raw;
	return JSON.stringify({...auth, tokenEnc: vaultEncrypt(vaultDecrypt(auth.tokenEnc, fromKey), toKey)});
}

export function clearStoredAuthJson(raw: string): string {
	const {tokenEnc, ...auth} = parseAuth(raw);
	return tokenEnc ? JSON.stringify({...auth, token: ""}) : raw;
}
