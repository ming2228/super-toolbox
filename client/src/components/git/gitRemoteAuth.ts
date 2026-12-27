import {accountStatus, type GitAccount, type RemoteAccounts} from "./gitAccountsModel.ts";
import {httpsOrigin} from "../../../../shared/gitHttpsOrigin.ts";

export type Auth = {ssh: "agent" | "system" | "key"; key?: string; helper: string};
export type CredentialChoice = {
	candidate?: string;
	selection?: string;
	credentials?: {username: string; password: string; remember: boolean; isDefault: boolean};
	auth?: Auth;
	bind?: boolean;
	isDefault?: boolean;
};

export const sshAddress = (url: string) => /^ssh:\/\/|^[\w.-]+@[\w.-]+:/.test(url);
export const webAddress = (url: string) => /^https?:\/\//.test(url);
export const httpRisk = "HTTP 会明文传输账号和令牌，建议使用 HTTPS。";

export function protocolCandidate(url: string, protocol: "http" | "https" | "ssh") {
	// A custom web port is rarely an SSH port. Let users correct the proposed URL before verification.
	const match = /^(?:(?:https?|ssh):\/\/(?:[\w.-]+@)?([\w.-]+)(?::\d+)?\/|[\w.-]+@([\w.-]+):)([\w./~+-]+)$/.exec(url);
	if (!match) return "";
	const host = match[1] || match[2];
	return (protocol === "ssh" ? "git@" + host + ":" : protocol + "://" + host + "/") + match[3];
}

export function serviceAccounts(url: string, accounts: GitAccount[]) {
	const origin = httpsOrigin(/^https?:\/\/[^/]+/.exec(url)?.[0] ?? "");
	return origin ? accounts.filter(account => account.origin === origin) : [];
}

export function accountSummary(info?: RemoteAccounts) {
	if (!info) return "未指定";
	if (info.selection === "system") return "系统凭据管理器";
	const auto = !info.selection || info.selection === "auto";
	if ((auto || info.selection === "legacy") && info.legacyUser) return info.legacyUser + " · 仓库凭证";
	const account = info.accounts.find(a => auto ? a.isDefault : a.id === info.selection);
	if (!account) return auto ? "未指定" : "绑定的凭证不可用";
	return account.username + (auto ? " · 服务默认" : " · 已绑定") +
		(!account.available || account.verified === false ? " · " + accountStatus(account) : "");
}

export type AuthResult = {
	authenticated?: boolean | null;
	authStatus?: "verified" | "unverified" | "bound" | "invalid";
	authWarning?: string;
};

export function authFeedback(result?: AuthResult) {
	if (result?.authStatus === "invalid") {
		return {warning:true, text:(result.authWarning || "凭证无效，未保存。") + " 请在「远端管理 → 修改认证」重新输入，无需重复执行 Git 操作。"};
	}
	if (result?.authWarning) return {warning:true, text:result.authWarning};
	switch (result?.authStatus) {
		case "verified": return {warning:false, text:"凭证已验证、保存并绑定到此远端。"};
		case "unverified": return {warning:true, text:"凭证已保存并绑定到此远端，身份尚未验证。"};
		case "bound": return {warning:false, text:"已将所选账号绑定到此远端。"};
	}
}

export function sshSummary(auth?: Auth) {
	if (!auth) return "未指定";
	if (auth.ssh === "key") return auth.key || "指定密钥不可用";
	return auth.ssh === "agent" ? "SSH Agent" : "系统 OpenSSH";
}

export type Operation = {remote?: string; url?: string | null; newUrl?: string; confirm?: string; setup?: boolean; pullTarget?: boolean; head?: string};

export function authenticatedOperation<T extends {success: boolean}>(action: string, body: Operation,
	request: (action: string, body: object) => Promise<T>) {
	let url = body.newUrl ?? body.url ?? "";
	const changesRemote = !["clone", "add", "edit"].includes(action);
	async function send(choice?: CredentialChoice) {
		const {candidate = url, ...auth} = choice ?? {};
		const insecureConfirmed = candidate.startsWith("http://");
		const address = action === "edit" ? {newUrl:candidate} : {url:candidate};
		if (candidate !== url && changesRemote) {
			// Verify the new address without storing the secret twice. Preserve the original branch and commit guards.
			const verify = action === "test" ? auth : {...auth, bind:false, isDefault:false,
				credentials:auth.credentials && {...auth.credentials, remember:false, isDefault:false}};
			const result = await request("edit", {remote:body.remote, url, newUrl:candidate, ...verify, insecureConfirmed});
			if (!result.success) return result;
			url = candidate;
			if (action === "test") return result;
		}
		url = candidate;
		return request(action, {...body, ...address, ...auth, insecureConfirmed});
	}
	return {send, changesRemote, currentUrl:() => url};
}

// Only the server decides which bound/default credential is eligible. Every retry needs an explicit choice.
export async function withAuthentication<T extends {success: boolean; code: number; message: string}>(
	send: (choice?: CredentialChoice) => Promise<T>,
	choose: (failure?: T) => Promise<CredentialChoice | undefined>,
	edit = false
) {
	let choice = edit ? await choose() : undefined;
	if (edit && !choice) return;
	let response = await send(choice);
	while (!response.success && (response.code === 428 || response.code === 422)) {
		choice = await choose(response);
		if (!choice) return;
		response = await send(choice);
	}
	return response;
}
