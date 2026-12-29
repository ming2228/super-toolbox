export type Credential = {token: string; expiresAt?: number};

export const credentialKey = (id: string) => id === "local" ? "super-toolbox:account-session" : "super-toolbox:account-session:" + id;

export function storageKeys(name: "localStorage" | "sessionStorage") {
	try { return Object.keys(window[name]); }
	catch { return []; }
}

export function readCredential(key: string): Credential | undefined {
	try {
		const raw = window.localStorage?.getItem(key);
		if (raw) {
			const value = JSON.parse(raw);
			if (typeof value?.token === "string" && value.token) {
				if (value.expiresAt != null && (!Number.isFinite(value.expiresAt) || value.expiresAt <= Date.now())) {
					if (window.localStorage.getItem(key) === raw) window.localStorage.removeItem(key);
					return;
				}
				return value;
			}
			return;
		}
	} catch { /* Storage may be disabled or contain an invalid entry. */ }
	try {
		const token = window.sessionStorage.getItem(key);
		return token ? {token} : undefined;
	} catch { return undefined; }
}

export function writeCredential(key: string, {token, expiresAt}: Credential) {
	// An older server cannot supply a trustworthy persistence deadline.
	if (!window.localStorage || !Number.isFinite(expiresAt)) {
		window.sessionStorage.setItem(key, token);
		window.localStorage?.removeItem(key);
		return;
	}
	window.localStorage.setItem(key, JSON.stringify({token, expiresAt}));
	window.sessionStorage.removeItem(key);
}
