import {randomBytes} from "node:crypto";
import type {DatabaseCell} from "../../../shared/databaseManager.js";

const previewLength = 4096;
const expiryMs = 300_000;
const cacheBudget = 128 * 1024 * 1024;

type Entry = {connectionId: string; session: string | undefined; text: Buffer; expiresAt: number};

export class MysqlCellTexts {
	private entries = new Map<string, Entry>();
	private bytes = 0;

	get hasEntries(): boolean {
		return this.entries.size > 0;
	}

	preview(text: string, connectionId?: string, session?: string): DatabaseCell {
		if (text.length <= previewLength) return text;
		const preview = {kind: "truncated" as const, text: text.slice(0, previewLength)};
		if (connectionId === undefined || Buffer.byteLength(text) > cacheBudget) return preview;

		const raw = Buffer.from(text);
		for (const [id, entry] of this.entries) {
			if (this.bytes + raw.length <= cacheBudget) break;
			this.remove(id, entry);
		}
		const textId = randomBytes(16).toString("hex");
		this.entries.set(textId, {connectionId, session, text: raw, expiresAt: Date.now() + expiryMs});
		this.bytes += raw.length;
		return {...preview, textId};
	}

	read(connectionId: string, textId: string, session?: string): string | undefined {
		const entry = this.entries.get(textId);
		if (!entry || entry.connectionId !== connectionId || entry.session !== session) return undefined;
		if (entry.expiresAt <= Date.now()) {
			this.remove(textId, entry);
			return undefined;
		}
		entry.expiresAt = Date.now() + expiryMs;
		this.entries.delete(textId);
		this.entries.set(textId, entry);
		return entry.text.toString("utf8");
	}

	forget(connectionId: string, session?: string): void {
		for (const [id, entry] of this.entries) {
			if (entry.connectionId === connectionId && (session === undefined || entry.session === session)) this.remove(id, entry);
		}
	}

	sweep(locked: boolean): void {
		const now = Date.now();
		for (const [id, entry] of this.entries) if (locked || entry.expiresAt <= now) this.remove(id, entry);
	}

	private remove(id: string, entry: Entry): void {
		this.entries.delete(id);
		this.bytes -= entry.text.length;
	}
}
