import {randomBytes, timingSafeEqual} from "../../storage/native.js";

let sessionKeyMaterial: string | null = null;
let sessionExpiresAt = 0;
let sessionIdleTimeoutMs = 0;
let unlockFailCount = 0;
let workspaceSession = false;
let browserToken: string | null = null;

const VAULT_COOKIE_NAME = "super_toolbox_vault_session";

export function clearVaultSession(): void {
	workspaceSession = false;
	sessionKeyMaterial = null;
	sessionExpiresAt = 0;
	sessionIdleTimeoutMs = 0;
	browserToken = null;
}

// The trusted desktop worker is already scoped to one authenticated account.
// Its lifetime is controlled by the Rust account service, without a second cookie.
export function setWorkspaceSession(keyMaterial: string): void {
	clearVaultSession();
	workspaceSession = true;
	sessionKeyMaterial = keyMaterial;
}

export function setVaultSession(keyMaterial: string, idleTimeoutMs: number): void {
	workspaceSession = false;
	sessionKeyMaterial = keyMaterial;
	sessionIdleTimeoutMs = idleTimeoutMs;
	sessionExpiresAt = Date.now() + idleTimeoutMs;
	browserToken = randomBytes(32).toString();
}

export function vaultBrowserCookie(secure: boolean): string {
	const token = browserToken ?? "";
	const expires = token ? "" : "; Max-Age=0";
	return `${VAULT_COOKIE_NAME}=${token}; Path=/mcpSettings; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}${expires}`;
}

export function hasWorkspaceSession(): boolean {
	return workspaceSession && sessionKeyMaterial !== null;
}

export function getVaultBrowserSessionExpiry(cookies: string | undefined, touch = false): number | null {
	const supplied = cookies?.split(";").map((item) => item.trim())
		.find((item) => item.startsWith(`${VAULT_COOKIE_NAME}=`))?.slice(VAULT_COOKIE_NAME.length + 1);
	if (!browserToken || !supplied || !/^[A-Za-z0-9_-]{43}$/.test(supplied) || Date.now() >= sessionExpiresAt ||
		!timingSafeEqual(Buffer.from(browserToken), Buffer.from(supplied))) return null;
	if (touch) getVaultSessionKey();
	return sessionExpiresAt;
}

export function getVaultSessionKey(): string | null {
	if (!hasVaultSession()) {
		sessionKeyMaterial = null;
		sessionExpiresAt = 0;
		browserToken = null;
		return null;
	}
	sessionExpiresAt = Date.now() + sessionIdleTimeoutMs;
	return sessionKeyMaterial;
}

export function hasVaultSession(): boolean {
	return sessionKeyMaterial !== null && (workspaceSession || Date.now() < sessionExpiresAt);
}

export function getVaultSessionIdleTimeoutMs(): number {
	return sessionIdleTimeoutMs;
}

export function isVaultUnlocked(): boolean {
	return getVaultSessionKey() !== null;
}

export function getUnlockFailCount(): number {
	return unlockFailCount;
}

export function recordUnlockFailure(): number {
	unlockFailCount += 1;
	return unlockFailCount;
}

export function resetUnlockFailures(): void {
	unlockFailCount = 0;
}
