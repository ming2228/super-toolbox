import type {ConnectionOptions} from "mysql2";
import type {MysqlTransport} from "../../../shared/databaseManager.js";

export function mysqlTransportOptions(transport?: MysqlTransport): Pick<ConnectionOptions, "ssl" | "serverPublicKey"> {
	return {
		ssl: transport?.tls ? {ca: transport.ca || undefined, rejectUnauthorized: true, verifyIdentity: true} : undefined,
		serverPublicKey: transport?.serverPublicKey || undefined
	};
}
