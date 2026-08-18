/** 后端 vault 未解锁/未设置密钥时抛出的错误均含这两个关键词之一。 */
export function isVaultLockedMessage(msg: string): boolean {
	return msg.includes("解锁") || msg.includes("密钥");
}
