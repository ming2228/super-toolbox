export type GitAccount = {
	id: string; origin: string; username: string; isDefault: boolean; available: boolean; uses: number;
};

export type RemoteAccounts = {
	origin: string; selection: string; accounts: GitAccount[]; legacyUser?: string;
};

import {httpsOrigin} from "../../../../shared/gitHttpsOrigin.ts";

export function accountOptions({accounts, legacyUser, origin}: RemoteAccounts) {
	const matches = accounts.filter(account => account.origin === origin);
	const fallback = matches.find(account => account.isDefault);
	const selected = legacyUser ? legacyUser + " · 仓库凭据"
		: fallback ? fallback.username + " · 服务默认" + (fallback.available ? "" : "，凭据缺失") : "系统凭据管理器";
	return [
		{value: "auto", label: "自动匹配（" + selected + "）"},
		...matches.map(account => ({
			value: account.id, disabled: !account.available,
			label: account.username + (account.isDefault ? "（默认）" : "") + (account.available ? "" : "（凭据缺失）")
		})),
		{value: "system", label: "仅使用系统凭据管理器"}
	];
}

export {httpsOrigin};
export type Target = {repoId: string; repoName: string; remote: string; url: string; legacyUser?: string};

export function matchesTarget(url: string, origin?: string) {
	if (!origin) return /^(?:ssh:\/\/(?:[\w.][\w.-]*@)?[A-Za-z0-9][A-Za-z0-9.-]*(?::\d{1,5})?\/|[\w.][\w.-]*@[A-Za-z0-9][A-Za-z0-9.-]*:)[\w./~+-]+$/.test(url);
	const match = /^(https:\/\/[A-Za-z0-9][A-Za-z0-9.-]*(?::\d{1,5})?)\/[\w./~+-]+$/.exec(url);
	return !!match && httpsOrigin(match[1]) === origin;
}
