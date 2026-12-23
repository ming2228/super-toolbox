import {vaultDecrypt, vaultEncrypt} from "../../storage/native.js";
import {getVaultDb} from "./vaultDb.js";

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
