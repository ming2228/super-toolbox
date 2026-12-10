import {subscribeVaultStatusChanged} from "./vaultStatusSync.ts";

type GateResult<T> = {
	success: boolean;
	vaultLocked?: boolean;
	code: number;
	message: string;
	result?: T | null;
};

const waiters: Array<(unlocked: boolean) => void> = [];

subscribeVaultStatusChanged(() => {
	resolveVaultUnlockWaiters(true);
});

export function shouldSkipVaultLockedRetry(uri: string): boolean {
	let path = uri;
	try {
		if (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(uri)) path = new URL(uri).pathname;
	} catch {
		path = uri;
	}
	return /(?:^|\/)vault(?:\/|$)/.test(path) || /(?:^|\/)localFiles\/inbox(?:\/|$)/.test(path) ||
		/(?:^|\/)databaseManager\/(?:query\/diagnostics|connections\/[^/]+\/query\/(?:hover|progress\/[^/?]+))(?:\?|$)/.test(path);
}

export function resolveVaultUnlockWaiters(unlocked: boolean): void {
	const pending = waiters.splice(0, waiters.length);
	for (const resolve of pending) resolve(unlocked);
}

function waitForVaultUnlock(): Promise<boolean> {
	return new Promise((resolve) => {
		waiters.push(resolve);
	});
}

export async function retryAfterVaultUnlock<T extends GateResult<unknown>>(
	result: T,
	retry: () => Promise<T>,
	openUnlock: (() => void) | null
): Promise<T> {
	if (result.success || !result.vaultLocked || !openUnlock) return result;
	openUnlock();
	const unlocked = await waitForVaultUnlock();
	if (!unlocked) return result;
	return retry();
}
