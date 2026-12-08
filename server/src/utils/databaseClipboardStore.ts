import {isIP} from "node:net";
import {networkInterfaces} from "node:os";
import {vaultDecrypt, vaultEncrypt} from "./vaultCrypto.js";
import {getVaultDb} from "./vaultDb.js";

function normalizeAddress(input: string): string | undefined {
	const family = isIP(input);
	if (family === 4) return input;
	if (family !== 6) return;
	const address = input.split("%", 1)[0]!;
	const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
	const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(canonical);
	if (!mapped) return canonical;
	const high = Number.parseInt(mapped[1]!, 16);
	const low = Number.parseInt(mapped[2]!, 16);
	return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

export function databaseClipboardClientKey(ip: string, interfaces = networkInterfaces()): string {
	const address = normalizeAddress(ip);
	if (!address) throw Object.assign(new Error("无法识别客户端地址"), {statusCode: 400});
	const local = address === "::1" || address.startsWith("127.") ||
		Object.values(interfaces).some((entries) => entries?.some(({address: localAddress}) => normalizeAddress(localAddress) === address));
	return local ? "local" : address;
}

export function storeDatabaseClipboard(clientKey: string, cells: string[], keyMaterial: string): void {
	getVaultDb().prepare(`
		INSERT INTO database_grid_clipboard (client_key, cells_enc) VALUES (?, ?)
		ON CONFLICT(client_key) DO UPDATE SET cells_enc = excluded.cells_enc
	`).run(clientKey, vaultEncrypt(JSON.stringify(cells), keyMaterial));
}

export function matchDatabaseClipboard(clientKey: string, text: string, keyMaterial: string): string[] | null {
	const row = getVaultDb().prepare("SELECT cells_enc FROM database_grid_clipboard WHERE client_key = ?")
		.get(clientKey) as {cells_enc: string} | undefined;
	if (!row) return null;
	const cells = JSON.parse(vaultDecrypt(row.cells_enc, keyMaterial)) as string[];
	return cells.join("\n") === text ? cells : null;
}

export function reencryptDatabaseClipboards(fromKey: string, toKey: string): void {
	const db = getVaultDb();
	const entries = db.prepare("SELECT client_key, cells_enc FROM database_grid_clipboard")
		.all() as {client_key: string; cells_enc: string}[];
	const update = db.prepare("UPDATE database_grid_clipboard SET cells_enc = ? WHERE client_key = ?");
	for (const {client_key, cells_enc} of entries) {
		update.run(vaultEncrypt(vaultDecrypt(cells_enc, fromKey), toKey), client_key);
	}
}

export function clearDatabaseClipboards(): void {
	getVaultDb().prepare("DELETE FROM database_grid_clipboard").run();
}
