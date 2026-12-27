import type {ImageConvertConfig} from "./cosImageConvert.ts";

type Media = "image" | "video";
type Entry = {id:string; file:File; type:Media; controller:AbortController; url?:string};

// Each open owns its defaults. A pending local save also takes precedence
// when the dialog reopens before the debounce or network request finishes.
export class UploadDefaults {
	private current: {configEdited:boolean; domainEdited:boolean} | null = null;
	private pendingSave?: symbol;

	open() {
		const session = {configEdited:!!this.pendingSave, domainEdited:false};
		this.current = session;
		return {
			active: () => this.current === session,
			acceptConfig: () => this.current === session && !session.configEdited,
			acceptDomain: () => this.current === session && !session.domainEdited
		};
	}

	editConfig() {
		if (this.current) this.current.configEdited = true;
		const save = Symbol();
		this.pendingSave = save;
		return () => {
			if (this.pendingSave === save) this.pendingSave = undefined;
		};
	}

	editDomain() {
		if (this.current) this.current.domainEdited = true;
	}

	freezeDefaults() {
		if (!this.current) return;
		this.current.configEdited = true;
		this.current.domainEdited = true;
	}

	close() {
		this.current = null;
	}
}

// A defaults response may have queued a React update just before the click.
// Keep the settings visible at click time without losing thumbnail updates.
export function freezeUploadBatch<T extends {id:string; convert:ImageConvertConfig; convertCustomized:boolean}>(pending: readonly T[]) {
	const files = pending.map(item => ({...item, convert:{...item.convert}}));
	const byId = new Map(files.map(item => [item.id, item]));
	return {
		files,
		syncSettings: (items:T[]) => items.map(item => {
			const snapshot = byId.get(item.id);
			return snapshot ? {...item, convert:snapshot.convert, convertCustomized:snapshot.convertCustomized} : item;
		})
	};
}

// Track the active request synchronously, including global config loads that
// may finish in a callback from an earlier render.
export class ConversionPreview {
	private current: {id:string; convertCustomized:boolean} | null = null;

	start({id, convertCustomized}: {id:string; convertCustomized:boolean}) {
		const request = {id, convertCustomized};
		this.current = request;
		return () => this.current === request;
	}

	invalidate(id?:string) {
		if (!this.current || (id === undefined ? this.current.convertCustomized : this.current.id !== id)) return false;
		this.clear();
		return true;
	}

	clear() {
		this.current = null;
	}
}

// Conversion and thumbnail generation may finish in either order.
export function originalPreview(files: readonly {id:string; preview:string}[], id:string | null) {
	return id === null ? null : files.find(item => item.id === id)?.preview || null;
}

function measure(url:string, type:Media, signal:AbortSignal): Promise<string> {
	return new Promise(resolve => {
		const media = type === "video" ? document.createElement("video") : new Image();
		const cancel = () => finish("");
		const timeout = setTimeout(cancel, 15000);
		function finish(size:string) {
			clearTimeout(timeout);
			signal.removeEventListener("abort", cancel);
			media.onerror = media.onload = null;
			if (media instanceof HTMLVideoElement) media.onloadedmetadata = null;
			media.removeAttribute("src");
			if (media instanceof HTMLVideoElement) media.load();
			resolve(size);
		}
		signal.addEventListener("abort", cancel, {once:true});
		media.onerror = cancel;
		if (media instanceof HTMLVideoElement) {
			media.preload = "metadata";
			media.onloadedmetadata = () => finish(media.videoWidth + "×" + media.videoHeight);
		} else {
			media.onload = () => finish(media.naturalWidth + "×" + media.naturalHeight);
		}
		media.src = url;
	});
}

// One queue across drops. Each preview URL is owned until removal or dialog close.
export class CosPreviewQueue {
	private entries = new Map<string, Entry>();
	private pending = new Set<string>();
	private running = 0;
	private read: typeof measure;
	private ready: (id:string, preview:string, dimensions:string) => void;

	constructor(ready: CosPreviewQueue["ready"], read = measure) {
		this.ready = ready;
		this.read = read;
	}

	add(id:string, file:File, type:Media) {
		this.entries.set(id, {id, file, type, controller:new AbortController()});
		this.pending.add(id);
		this.pump();
	}

	remove(id:string) {
		const entry = this.entries.get(id);
		if (!entry) return;
		this.pending.delete(id);
		this.entries.delete(id);
		entry.controller.abort();
		if (entry.url) URL.revokeObjectURL(entry.url);
	}

	clear() {
		for (const id of this.entries.keys()) this.remove(id);
	}

	private pump() {
		while (this.running < 3 && this.pending.size) {
			const id = this.pending.values().next().value!;
			this.pending.delete(id);
			this.running++;
			void this.load(this.entries.get(id)!).finally(() => {
				this.running--;
				this.pump();
			});
		}
	}

	private async load(entry:Entry) {
		const {id, file, type, controller} = entry;
		try {
			entry.url = URL.createObjectURL(file);
			const size = await this.read(entry.url, type, controller.signal);
			if (controller.signal.aborted) return;
			if (size) this.ready(id, entry.url, size);
			else this.remove(id);
		} catch {
			// A failed thumbnail must not prevent uploading the original file.
			if (!controller.signal.aborted) this.remove(id);
		}
	}
}
