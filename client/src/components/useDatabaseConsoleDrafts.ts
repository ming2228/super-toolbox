import {isLocalRunnerService} from "../http/serviceContext.ts";
import {guardDraft} from "../utils/draftGuard.ts";
import {useCallback, useEffect, useRef, useState} from "react";
import type {DatabaseConsoleDraft, DatabaseConsoleVersion} from "../../../shared/databaseManager.ts";
import manager from "../http/databaseManager.ts";

type PendingDraft = {draft: DatabaseConsoleDraft; saving?: Promise<boolean>; timer?: ReturnType<typeof setTimeout>; version: DatabaseConsoleVersion};
const keyOf = ({id, generation}: DatabaseConsoleVersion) => `${id}:${generation}`;

export function useDatabaseConsoleDrafts() {
	const pending = useRef(new Map<string, PendingDraft>());
	const [errors, setErrors] = useState<Record<string, string>>({});

	useEffect(() => guardDraft(() => pending.current.size > 0), []);

	const flush = useCallback((console: DatabaseConsoleVersion): Promise<boolean> => {
		const key = keyOf(console);
		const entry = pending.current.get(key);
		if (!entry) return Promise.resolve(true);
		clearTimeout(entry.timer);
		entry.timer = undefined;
		if (entry.saving) return entry.saving;
		const save = async () => {
			for (;;) {
				const draft = entry.draft;
				const response = await manager.saveConsole(console, draft);
				if (!response.success) {
					setErrors((current) => ({...current, [key]: response.message}));
					return false;
				}
				if (entry.draft === draft) {
					pending.current.delete(key);
					setErrors((current) => {
						if (!(key in current)) return current;
						const next = {...current};
						delete next[key];
						return next;
					});
					return true;
				}
			}
		};
		entry.saving = save().finally(() => {entry.saving = undefined;});
		return entry.saving;
	}, []);

	// Bound the batching window from the first edit. Closing a tab or leaving
	// this component still flushes its latest version immediately.
	useEffect(() => {
		const drafts = pending.current;
		return () => {
			for (const entry of drafts.values()) if (entry.timer !== undefined) void flush(entry.version);
		};
	}, [flush]);

	const update = (console: DatabaseConsoleVersion, draft: DatabaseConsoleDraft) => {
		const key = keyOf(console);
		const entry: PendingDraft = pending.current.get(key) ?? {draft, version: console};
		entry.draft = draft;
		pending.current.set(key, entry);
		if (isLocalRunnerService()) void flush(console);
		else if (!entry.saving && entry.timer === undefined) {
			entry.timer = setTimeout(() => void flush(console), 350);
		}
	};

	return {update, flush, errorFor: (console: DatabaseConsoleVersion) => errors[keyOf(console)]};
}
