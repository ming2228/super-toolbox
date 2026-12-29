import {readCredential, writeCredential, credentialKey} from "./sessionStore.ts";
import type {ServiceConnection} from "./serviceConnections.ts";
import {normalizeServer} from "./webServer.ts";
import {isDesktopApp} from "./apiBase.ts";
import http from "./defaultInstance.ts";
import {usesLocalService, rememberUser, activeServiceId} from "./serviceContext.ts";
import {userPrefix} from "../utils/userStorage.ts";
import {restoreAccountSession, prepareLogin, setAccountSession, validateSession} from "./accountSession.ts";

export type ProjectLevel = import("./projectRunner").Grant;
export type Account = {
 id: string; username: string; parentId: string | null; custodianId: string | null;
 status: "active" | "disabled" | "deleted" | "frozen" | "orphan";
 features: string[]; delegable: string[]; deleted: boolean; disabled: boolean;
 projectLevel?: ProjectLevel | null; delegableProjectLevel?: ProjectLevel | null;
};
export type RoleItem = {feature: string; delegate: boolean; level?: ProjectLevel};
export type Role = {id: string; name: string; ownerId: string; items: RoleItem[]};
export type Grant = Partial<RoleItem> & {
 id: string; by: string; to: string | null; roleId?: string;
 activeFeatures?: string[]; activeProjectLevel?: ProjectLevel | null;
};
export type ResourceKind = "mysql" | "redis" | "cos" | "http" | "httpEditor";
export type HttpResource = {
 id: string; name: string; parentId: string | null; editor: boolean; delegate: boolean; by?: string;
};

export async function getHttpResources() {
 return unwrap(await http.post<{resources: HttpResource[]}>("/httpClient/collab", {action: "resources"})).resources;
}

export type ResourceShare = {
 id: string; kind: ResourceKind; resourceId: string; by: string; to: string;
 byName: string; toName: string; delegate: boolean; active: boolean;
 roleId?: string; roleName?: string; reason?: string;
};
export type Snapshot = {shares?: ResourceShare[]; names?: Record<string,string>; me: string; users: Account[]; roles: Role[]; grants: Grant[]};
export type Session = {id: string; username: string; features: string[]; hasPassword: boolean; hasRecoveryKey: boolean; expiresAt?: number};

function unwrap<T>(res: AppClient.Result<T>): T {
 if (!res.success) throw new Error(res.message || "账户服务不可用");
 return res.result;
}

type Authenticated = Session & {token: string};
export async function session(): Promise<Session | null> {
 const token = restoreAccountSession();
 const data = unwrap(await http.get<Authenticated | null>("/accounts/session"));
 if (!data) {
  setAccountSession("");
  return data;
 }
 if (!data.id || (!data.token && !(usesLocalService() && data.id === "root" && data.token === ""))) throw new Error("登录凭证无效");
 validateSession(token, data, async () => unwrap(await http.post<Authenticated>("/accounts/renew", {})));
 rememberUser(data.username);
 return data;
}
// The editable login target must never inherit a previous service's headers.
type LoginTarget = string | ServiceConnection;
async function targetAuth<T>(target: LoginTarget, path: string, body: object): Promise<T> {
 const headers: Record<string, string> = {"Content-Type": "application/json"};
 let url: string;
 if (typeof target === "string") {
  url = normalizeServer(target);
  if (!url || isDesktopApp()) throw new Error("服务地址无效");
 } else {
  if (!isDesktopApp() || !window.superToolboxSession || !target.id || target.id === "local" || target.id === activeServiceId()) {
   throw new Error("请选择其他服务");
  }
  // Only send desktop credentials to the built-in proxy, never to the typed URL.
  url = window.location.origin;
  headers["X-Super-Toolbox-Desktop"] = window.superToolboxSession;
  headers["X-Super-Toolbox-Service"] = target.id;
 }
 try {
  const response = await fetch(url + path, {
   method: "POST", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
   headers, body: JSON.stringify(body),
   signal: AbortSignal.timeout(15000),
  });
  const data = await response.json();
  if (typeof data?.success !== "boolean") throw new Error("无效的服务响应");
  if (!response.ok && data.success) throw new Error("服务请求失败");
  return unwrap<T>(data);
 } catch (error) {
  if (error instanceof TypeError || error instanceof SyntaxError || error instanceof DOMException) {
   throw new Error("无法连接 Super Toolbox，请检查服务地址、网络和跨域设置");
  }
  throw error;
 }
}

export async function login(username: string, password: string, server?: LoginTarget) {
 if (server && typeof server !== "string") {
  const key = credentialKey(server.id);
  const before = readCredential(key)?.token;
  const data = await targetAuth<Authenticated>(server, "/accounts/login", {username, password});
  if (!data?.id || !data.token || typeof data.token !== "string") throw new Error("登录凭证无效");
  if (readCredential(key)?.token !== before) throw new Error("登录状态已变更，请刷新页面");
  writeCredential(key, data);
  return;
 }
 const save = usesLocalService() ? undefined : prepareLogin(server);
 if (server !== undefined) {
  const data = await targetAuth<Authenticated>(server, "/accounts/login", {username, password});
  if (!data?.id || typeof data.token !== "string") throw new Error("登录凭证无效");
  return save?.(data);
 }
 const data = unwrap(await http.post<Authenticated>("/accounts/login", {username, password}));
 save?.(data);
}
export async function logout() {
 try {
  unwrap(await http.post("/accounts/logout", {}));
 } finally {
  if (!usesLocalService()) setAccountSession("");
  else rememberUser();
 }
}
export async function getAccounts(): Promise<Snapshot> {
 return unwrap(await http.get<Snapshot>("/accounts/tree"));
}
export async function changeAccount(body: Record<string, unknown>): Promise<Snapshot> {
 const snapshot = unwrap(await http.post<Snapshot>("/accounts/change", body));
 if (body.action === "purge" && typeof body.id === "string") {
  const prefix = userPrefix(body.id,activeServiceId());
  try {
   for (const key of Object.keys(localStorage)) if (key.startsWith(prefix)) localStorage.removeItem(key);
  } catch { /* Storage may be disabled by the device. */ }
 }
 return snapshot;
}

// Read through the current document's credentials without rotating or restoring them.
export async function currentFeatures(id: string) {
 const account = unwrap(await http.get<Session | null>("/accounts/session"));
 return account?.id === id ? account.features : null;
}

export async function recoveryStatus() {
 const account = unwrap(await http.get<Session | null>("/accounts/session"));
 if (!account) throw new Error("请重新登录");
 return {
  root: account.id === "root",
  hasRecoveryKey: account.hasRecoveryKey,
  needsPassword: !(usesLocalService() && account.id === "root" && !account.hasPassword),
 };
}
export async function generateRecoveryKey(currentPassword: string) {
 return unwrap(await http.post<{recoveryKey: string}>("/accounts/recovery/generate", {currentPassword}));
}
export async function revokeRecoveryKey(currentPassword: string) {
 return unwrap(await http.post<null>("/accounts/recovery/revoke", {currentPassword}));
}
export async function recoverAccount(username: string, recoveryKey: string, password: string, server?: LoginTarget) {
 const body = {username: username.trim(), recoveryKey: recoveryKey.trim(), password};
 if (server !== undefined) return targetAuth<null>(server, "/accounts/recover", body);
 return unwrap(await http.post<null>("/accounts/recover", body));
}
