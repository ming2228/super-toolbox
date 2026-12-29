import {userStorage} from "./userStorage.ts";
import type {MediaMeta} from "../http/localFiles.ts";
import type {DocumentProgress, DocumentProgressInput} from "../http/documentViewer.ts";

type HistoryStorage = Pick<Storage, "getItem" | "setItem">;
export type PlaybackHistory = MediaMeta & {project: string; updatedAt: string};
export type LinkValidity = "valid" | "invalid" | "unknown";

export function playbackLinkValidity(response: {code: number; result?: {type?: string; isVideo?: boolean} | null}): LinkValidity {
	if ([403, 404, 410].includes(response.code)) return "invalid";
	if (response.code !== 200 || !response.result) return "unknown";
	return response.result.type === "file" && response.result.isVideo ? "valid" : "invalid";
}

const PLAYBACK_KEY = "super-toolbox:playback-history:v1";
const READING_KEY = "super-toolbox:reading-history:v1";
const MAX_ITEMS = 200;
const validMd5 = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
const finite = (value: unknown, fallback: number) => typeof value === "number" && Number.isFinite(value) ? value : fallback;

function isPlayback(value: unknown): value is PlaybackHistory {
	if (!value || typeof value !== "object") return false;
	const item = value as PlaybackHistory;
	return validMd5(item.contentMd5) && typeof item.project === "string" && typeof item.lastPath === "string"
		&& Number.isFinite(item.position) && item.position >= 0 && (item.duration === null || Number.isFinite(item.duration))
		&& typeof item.hasCover === "boolean" && typeof item.updatedAt === "string";
}

function isReading(value: unknown): value is DocumentProgress {
	if (!value || typeof value !== "object") return false;
	const item = value as DocumentProgress;
	return validMd5(item.contentMd5) && typeof item.fileName === "string" && ["pdf", "docx", "doc"].includes(item.docType)
		&& Number.isFinite(item.pageNumber) && item.pageNumber >= 1 && Number.isFinite(item.numPages) && item.numPages >= 0
		&& Number.isFinite(item.zoom) && item.zoom >= 0.25 && item.zoom <= 4
		&& Number.isFinite(item.scrollRatio) && item.scrollRatio >= 0 && item.scrollRatio <= 1 && typeof item.updatedAt === "string";
}

/** Personal activity stays in the browser. Server metadata is only used for file identity and covers. */
export function createBrowserHistory(storage: HistoryStorage) {
	function read<T>(key: string, valid: (value: unknown) => value is T): T[] {
		try {
			const parsed: unknown = JSON.parse(storage.getItem(key) ?? "[]");
			return Array.isArray(parsed) ? parsed.filter(valid).slice(0, MAX_ITEMS) : [];
		} catch { return []; }
	}
	function write(key: string, items: unknown[]): boolean {
		try { storage.setItem(key, JSON.stringify(items.slice(0, MAX_ITEMS))); return true; }
		catch { return false; }
	}
	const allPlayback = () => read(PLAYBACK_KEY, isPlayback);
	const listPlayback = (project: string) => allPlayback().filter(item => item.project === project);
	return {
		savePlayback(project: string, meta: MediaMeta): void {
			const contentMd5 = meta.contentMd5.toLowerCase();
			if (!project || !validMd5(contentMd5) || !meta.lastPath) return;
			const item: PlaybackHistory = {...meta, contentMd5, project, position: Math.max(0, finite(meta.position, 0)),
				duration: meta.duration != null && meta.duration > 0 ? finite(meta.duration, 0) || null : null, updatedAt: new Date().toISOString()};
			write(PLAYBACK_KEY, [item, ...allPlayback().filter(old => !(old.project === project && (old.contentMd5 === contentMd5 || old.lastPath === item.lastPath)))]);
		},
		listPlayback,
		withPlayback(project: string, meta: MediaMeta): MediaMeta {
			const own = listPlayback(project).find(item => item.contentMd5 === meta.contentMd5);
			return {...meta, position: own?.position ?? 0, duration: meta.duration ?? own?.duration ?? null};
		},
		async prunePlayback(project: string, validate: (item: PlaybackHistory) => Promise<LinkValidity>): Promise<void> {
			const snapshot = listPlayback(project);
			const invalid = new Set<string>();
			// Bound concurrent lightweight file-info checks; never download media for validation.
			for (let index = 0; index < snapshot.length; index += 4) {
				await Promise.all(snapshot.slice(index, index + 4).map(async item => {
					try { if (await validate(item) === "invalid") invalid.add(JSON.stringify(item)); }
					catch { /* Offline and transient failures are not proof that a share expired. */ }
				}));
			}
			if (invalid.size) write(PLAYBACK_KEY, allPlayback().filter(item => !invalid.has(JSON.stringify(item))));
		},
		saveReading(input: DocumentProgressInput): DocumentProgress | null {
			const contentMd5 = input.contentMd5.toLowerCase();
			if (!validMd5(contentMd5) || !input.fileName || !["pdf", "docx", "doc"].includes(input.docType)) return null;
			const item: DocumentProgress = {contentMd5, fileName: input.fileName, docType: input.docType,
				pageNumber: Math.max(1, Math.floor(finite(input.pageNumber, 1))), numPages: Math.max(0, Math.floor(finite(input.numPages, 0))),
				zoom: Math.max(0.25, Math.min(4, finite(input.zoom, 1))), scrollRatio: Math.max(0, Math.min(1, finite(input.scrollRatio, 0))),
				updatedAt: new Date().toISOString()};
			return write(READING_KEY, [item, ...read(READING_KEY, isReading).filter(old => old.contentMd5 !== contentMd5)]) ? item : null;
		},
		getReading(contentMd5: string): DocumentProgress | null {
			return read(READING_KEY, isReading).find(item => item.contentMd5 === contentMd5.toLowerCase()) ?? null;
		}
	};
}

// Resolve localStorage at call time so blocked storage is handled by the same guarded code.
export const browserHistory = createBrowserHistory({
	getItem: key => userStorage.getItem(key),
	setItem: (key, value) => {
		userStorage.setItem(key, value);
		if (key === PLAYBACK_KEY) window.dispatchEvent(new Event("playback-history-change"));
	}
});
