import {createHash} from "node:crypto";
import {connect, isIP} from "node:net";
import type {Duplex} from "node:stream";
import mysql, {type Connection} from "mysql2/promise";
import ssh2 from "ssh2";
import type {MysqlConnInput} from "./mysqlConnStore.js";
import {mysqlTransportOptions} from "./mysqlTransport.js";

export type MysqlCredentials = Omit<MysqlConnInput, "name">;

function withTlsPeer<T extends Duplex>(stream: T, host: string): T {
	// mysql2 omits TLS SNI for an IP literal. Node uses the socket host to check the IP SAN.
	return Object.assign(stream, {_host: host});
}

export function managerConnectionOptions(cfg: MysqlCredentials) {
	return {
		host: cfg.host,
		port: cfg.port,
		user: cfg.user,
		password: cfg.password,
		...mysqlTransportOptions(cfg.transport),
		...(cfg.transport?.tls && isIP(cfg.host) ? {stream: () => withTlsPeer(connect(cfg.port, cfg.host).setNoDelay(true), cfg.host)} : {}),
		connectTimeout: 7000,
		multipleStatements: false,
		supportBigNumbers: true,
		bigNumberStrings: true,
		dateStrings: true,
		jsonStrings: true,
		charset: "utf8mb4"
	};
}

export async function openManagerConnection(cfg: MysqlCredentials, database?: string): Promise<Connection> {
	const options = {...managerConnectionOptions(cfg), database};
	const settings = cfg.transport?.ssh;
	let connection: Connection | undefined;
	let disconnect: (() => void) | undefined;
	try {
		if (settings) {
			if (!cfg.sshSecret) throw new Error("请填写 SSH 密码或私钥");
			const ssh = new ssh2.Client();
			disconnect = () => ssh.end();
			const stream = await new Promise<ssh2.ClientChannel>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("SSH 转发超时")), 9000);
				const fail = (error: Error) => {clearTimeout(timer); reject(error);};
				ssh.on("error", fail);
				ssh.once("close", () => fail(new Error("SSH 连接已关闭")));
				ssh.once("ready", () => ssh.forwardOut("127.0.0.1", 0, cfg.host, cfg.port, (error, channel) => {
					clearTimeout(timer);
					if (error) reject(error);
					else resolve(channel);
				}));
				try {
					ssh.connect({
						host: settings.host, port: settings.port, username: settings.user, readyTimeout: 7000,
						hostVerifier: (key: Buffer) =>
							"SHA256:" + createHash("sha256").update(key).digest("base64").replace(/=+$/, "") === settings.fingerprint,
						...(settings.auth === "key" ? {privateKey: cfg.sshSecret} : {password: cfg.sshSecret})
					});
				} catch (error) {
					fail(error as Error);
				}
			});
			stream.once("close", disconnect);
			connection = await mysql.createConnection({...options,
				stream: cfg.transport?.tls && isIP(cfg.host) ? withTlsPeer(stream, cfg.host) : stream});
			connection.once("end", disconnect);
			connection.once("error", disconnect);
		} else {
			connection = await mysql.createConnection(options);
		}
		if (cfg.settings?.readOnly) await connection.query("SET SESSION TRANSACTION READ ONLY");
		return connection;
	} catch (error) {
		connection?.destroy();
		disconnect?.();
		throw error;
	}
}
