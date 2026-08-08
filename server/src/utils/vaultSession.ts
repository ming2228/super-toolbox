let sessionKeyMaterial: string | null = null;
let sessionExpiresAt = 0;
let sessionIdleTimeoutMs = 0;
let unlockFailCount = 0;

export function clearVaultSession(): void {
	sessionKeyMaterial = null;
	sessionExpiresAt = 0;
	sessionIdleTimeoutMs = 0;
}

export function setVaultSession(keyMaterial: string, idleTimeoutMs: number): void {
	sessionKeyMaterial = keyMaterial;
	sessionIdleTimeoutMs = idleTimeoutMs;
	sessionExpiresAt = Date.now() + idleTimeoutMs;
}

export function getVaultSessionKey(): string | null {
	if (!sessionKeyMaterial || Date.now() >= sessionExpiresAt) {
		sessionKeyMaterial = null;
		sessionExpiresAt = 0;
		return null;
	}
	sessionExpiresAt = Date.now() + sessionIdleTimeoutMs;
	return sessionKeyMaterial;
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
