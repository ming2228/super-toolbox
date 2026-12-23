import type {MysqlTransport} from "../../../shared/databaseManager.js";

interface ServerOptions {
	host?: string;
	port?: number;
	user: string;
	password: string;
	database?: string;
}

interface MysqlOptions extends ServerOptions {
	transport?: MysqlTransport;
	serverPublicKey?: string;
	ssl?: {ca?: string};
	multipleStatements?: boolean;
}

// MySQL scalar values cross the QuickJS boundary as text, including large integers.
export type MysqlValue = string | null | {$binary: string};
export type RowDataPacket = Record<string, MysqlValue>;
export type ResultSetHeader = {affectedRows: number};
type QueryResult = RowDataPacket[] | ResultSetHeader;
type MysqlQuery = <Result extends QueryResult = QueryResult>(
	input: string | {sql: string; timeout?: number},
	params?: readonly unknown[]
) => Promise<[Result, {name: string}[]]>;

export interface Connection {
	query: MysqlQuery;
	execute: MysqlQuery;
	end(): Promise<void>;
}

export class Client {
	constructor(options: ServerOptions);
	connect(): Promise<void>;
	query(sql: string, params?: readonly string[]): Promise<{rows: Record<string, string | number | null>[]}>;
	end(): Promise<void>;
}

export default class Database {
	constructor(path: string);
	prepare(sql: string): {all(...params: unknown[]): Record<string, unknown>[]};
	close(): void;
	static existsSync(path: string): boolean;
	static createConnection(options: MysqlOptions): Promise<Connection>;
	static escapeId(identifier: string): string;
	static escape(value: string): string;
}
