import defaultInstance from "./defaultInstance.ts";
import {apiUrl} from "./apiBase.ts";

const BASE = apiUrl("/mysqlConn");

export type MysqlConnPublic = {
	id: string;
	name: string;
	host: string;
	port: number;
	user: string;
	updateAt: number;
};

export type MysqlConnInput = {
	name: string;
	host: string;
	port: number;
	user: string;
	password: string;
};

export type MysqlConnSecrets = {
	host: string;
	port: number;
	user: string;
	password: string;
};

export function listMysqlConns() {
	return defaultInstance.get<MysqlConnPublic[]>(BASE + "/list");
}

export function createMysqlConn(conn: MysqlConnInput) {
	return defaultInstance.post<MysqlConnPublic>(BASE + "/create", {conn});
}

export function updateMysqlConn(id: string, conn: Partial<MysqlConnInput>) {
	return defaultInstance.put<MysqlConnPublic>(BASE + `/${encodeURIComponent(id)}`, {conn});
}

export function deleteMysqlConn(id: string) {
	return defaultInstance.delete<{ok: boolean}>(BASE + `/${encodeURIComponent(id)}`);
}

export function getMysqlConnSecrets(id: string) {
	return defaultInstance.get<MysqlConnSecrets>(BASE + `/${encodeURIComponent(id)}/secrets`);
}

export default {
	listMysqlConns,
	createMysqlConn,
	updateMysqlConn,
	deleteMysqlConn,
	getMysqlConnSecrets
};
