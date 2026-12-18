import http from "./defaultInstance.ts";
import {setAccountSession} from "./accountSession.ts";

export type Account = {
 id: string; username: string; parentId: string | null; custodianId: string | null;
 status: "active" | "disabled" | "deleted" | "frozen" | "orphan";
 features: string[]; delegable: string[]; deleted: boolean; disabled: boolean;
};
export type RoleItem = {feature: string; delegate: boolean};
export type Role = {id: string; name: string; ownerId: string; items: RoleItem[]};
export type Grant = {activeFeatures?: string[]; id: string; by: string; to: string | null; roleId?: string; feature?: string; delegate?: boolean};
export type Snapshot = {names?: Record<string,string>; me: string; users: Account[]; roles: Role[]; grants: Grant[]};
export type Session = {id: string; username: string; features: string[]; hasPassword: boolean};

function unwrap<T>(res: AppClient.Result<T>): T {
 if (!res.success) throw new Error(res.message || "账户服务不可用");
 return res.result;
}

export async function session(): Promise<Session | null> {
 const data = unwrap(await http.get<(Session & {token: string}) | null>("/accounts/session"));
 setAccountSession(data?.token ?? "");
 return data;
}
export async function login(username: string, password: string) {
 unwrap(await http.post("/accounts/login", {username, password}));
}
export async function logout() {
 unwrap(await http.post("/accounts/logout", {}));
}
export async function getAccounts(): Promise<Snapshot> {
 return unwrap(await http.get<Snapshot>("/accounts/tree"));
}
export async function changeAccount(body: Record<string, unknown>): Promise<Snapshot> {
 const snapshot = unwrap(await http.post<Snapshot>("/accounts/change", body));
 if (body.action === "purge" && typeof body.id === "string") {
  const prefix = "node-tools:user:" + encodeURIComponent(body.id) + ":";
  try {
   for (const key of Object.keys(localStorage)) if (key.startsWith(prefix)) localStorage.removeItem(key);
  } catch { /* Storage may be disabled by the device. */ }
 }
 return snapshot;
}
