import {useCallback, useEffect, useRef, useState} from "react";
import type {DatabaseConsoleDraft, DatabaseConsoleVersion} from "../../../shared/databaseManager.ts";
import manager from "../http/databaseManager.ts";

type PendingDraft = {draft: DatabaseConsoleDraft; saving?: Promise<boolean>};
const keyOf = ({id, generation}: DatabaseConsoleVersion) => `${id}:${generation}`;

export function useDatabaseConsoleDrafts() {
	const pending = useRef(new Map<string, PendingDraft>());
	const [errors, setErrors] = useState<Record<string, string>>({});

	useEffect(() => {
		const beforeUnload = (event: BeforeUnloadEvent) => {
			if (!pending.current.size) return;
			event.preventDefault();
			event.returnValue = "";
		};
		window.addEventListener("beforeunload", beforeUnload);
		return () => window.removeEventListener("beforeunload", beforeUnload);
	}, []);

	const flush = useCallback((console: DatabaseConsoleVersion): Promise<boolean> => {
		const key = keyOf(console);
		const entry = pending.current.get(key);
		if (!entry) return Promise.resolve(true);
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

	const update = (console: DatabaseConsoleVersion, draft: DatabaseConsoleDraft) => {
		const key = keyOf(console);
		const entry = pending.current.get(key);
		if (entry) entry.draft = draft;
		else pending.current.set(key, {draft});
		void flush(console);
	};

	return {update, flush, errorFor: (console: DatabaseConsoleVersion) => errors[keyOf(console)]};
}
