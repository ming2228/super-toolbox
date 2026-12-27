export type GitAccount = {
	id: string; origin: string; username: string; isDefault: boolean; available: boolean; uses: number; testUrl?: string; verified?: boolean;
};

export function accountStatus(account: GitAccount) {
	if (!account.available) return "凭证缺失";
	if (account.verified === undefined) return "可用";
	return account.verified ? "已验证" : "未验证";
}

export type RemoteAccounts = {
	origin: string; selection: string; accounts: GitAccount[]; legacyUser?: string;
};

import {httpsOrigin, matchesHttpsRepository} from "../../../../shared/gitHttpsOrigin.ts";

export {httpsOrigin};
export type Target = {repoId: string; repoName: string; remote: string; url: string; selection?: string; legacyUser?: string};

export function assignedTargets(items: Target[], account: GitAccount) {
	return items.filter(item => item.selection === account.id && matchesTarget(item.url, account.origin));
}

export function matchesTarget(url: string, origin?: string) {
	if (!origin) return /^(?:ssh:\/\/(?:[\w.][\w.-]*@)?[A-Za-z0-9][A-Za-z0-9.-]*(?::\d{1,5})?\/|[\w.][\w.-]*@[A-Za-z0-9][A-Za-z0-9.-]*:)[\w./~+-]+$/.test(url);
	return matchesHttpsRepository(url, origin);
}
