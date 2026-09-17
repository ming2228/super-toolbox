/** 后端 vault 未解锁/未设置密钥时抛出的错误均含这两个关键词之一。 */
export function isVaultLockedMessage(msg: string): boolean {
	return msg.includes("解锁") || msg.includes("密钥");
}

export type VaultUnlockGateStatus = {
	userKeyEnabled: boolean;
	unlocked: boolean;
} | null;

export function needsVaultUnlock(status: VaultUnlockGateStatus): boolean {
	return !!status?.userKeyEnabled && !status.unlocked;
}

/** Keep-alive 页会缓存解锁弹窗。其它页面解锁后，已解锁则必须关掉本地弹窗。 */
export function nextVaultUnlockModalOpen(open: boolean, status: VaultUnlockGateStatus): boolean {
	if (!open) return false;
	if (!status) return true;
	return needsVaultUnlock(status);
}

export type ExternalVaultStatus =
	| {kind: "unlocked-elsewhere"}
	| {kind: "fetched"; status: VaultUnlockGateStatus};

export function resolveUnlockOpenAfterExternalChange(open: boolean, update: ExternalVaultStatus): boolean {
	if (update.kind === "unlocked-elsewhere") return false;
	return nextVaultUnlockModalOpen(open, update.status);
}
