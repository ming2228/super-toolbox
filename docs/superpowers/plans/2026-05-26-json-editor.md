# JSON 编辑器 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `/json-editor` page with left file panel (new/import/drag), right jsoneditor dual-mode editing, IndexedDB persistence, and Worker-based large JSON import.

**Architecture:** Pure utils (`jsonFile.ts`) + IndexedDB layer (`jsonEditorStorage.ts`) + extended `jsonFormat.worker.ts` for imports >96KB. React page composes `FileListPanel` and `JsonEditorPanel`; all persistence is client-side IndexedDB, no new server routes.

**Tech Stack:** React 19, Ant Design 6, Vite 8, jsoneditor 10, native indexedDB, Web Worker (existing `jsonFormat.worker.ts` pattern).

**Spec:** `docs/superpowers/specs/2026-05-26-json-editor-design.md`

---

## File Map

| File | Action | Responsibility |
|------|--------|----------------|
| `client/package.json` | Modify | Add `jsoneditor`, `@types/jsoneditor` |
| `client/src/utils/jsonFile.ts` | Create | Parse/format/minify, unique names, download, import orchestration |
| `server/tests/jsonFile.test.ts` | Create | Unit tests for pure jsonFile helpers |
| `client/src/utils/jsonFormat.worker.ts` | Modify | Add `import` mode; keep preview backward-compatible |
| `client/src/utils/jsonFormatAsync.ts` | Modify | Add `parseJsonImportAsync`; update preview to send `mode: "preview"` |
| `client/src/utils/jsonEditorStorage.ts` | Create | IndexedDB CRUD + `loadEditorState` |
| `client/src/components/jsonEditor/JsonEditorPanel.tsx` | Create | jsoneditor wrapper, toolbar actions |
| `client/src/components/jsonEditor/FileListPanel.tsx` | Create | File list, new/import/drag, rename/delete |
| `client/src/pages/JsonEditorPage.tsx` | Create | Page state, debounced save, file switching |
| `client/src/main.tsx` | Modify | Route `/json-editor` |
| `client/src/pages/HomePage.tsx` | Modify | Home card entry |
| `client/src/App.css` | Modify | Page layout + jsoneditor dark overrides |

---

### Task 1: Install jsoneditor dependency

**Files:**
- Modify: `client/package.json`

- [ ] **Step 1: Install packages**

Run from repo root:

```bash
npm install jsoneditor --prefix client
npm install -D @types/jsoneditor --prefix client
```

- [ ] **Step 2: Verify install**

Run:

```bash
node -e "import('jsoneditor').then(m => console.log('ok', typeof m.default))"
```

Expected: `ok function`

- [ ] **Step 3: Commit**

```bash
git add client/package.json client/package-lock.json
git commit -m "chore(client): add jsoneditor dependency"
```

---

### Task 2: Pure JSON file utilities + tests

**Files:**
- Create: `client/src/utils/jsonFile.ts`
- Create: `server/tests/jsonFile.test.ts`

- [ ] **Step 1: Write failing tests**

Create `server/tests/jsonFile.test.ts`:

```typescript
import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	formatJson,
	minifyJson,
	nextUntitledName,
	parseAndFormatJson,
	resolveUniqueFileName,
	validateJson
} from "../../client/src/utils/jsonFile.ts";

describe("parseAndFormatJson", () => {
	it("pretty-prints object", () => {
		assert.equal(parseAndFormatJson('{"a":1}'), '{\n  "a": 1\n}');
	});
	it("throws on invalid json", () => {
		assert.throws(() => parseAndFormatJson("{"), /JSON/i);
	});
});

describe("validateJson", () => {
	it("ok for valid json", () => {
		assert.deepEqual(validateJson("{}"), {ok: true});
	});
	it("error for invalid json", () => {
		const res = validateJson("{");
		assert.equal(res.ok, false);
		if (!res.ok) assert.match(res.error, /JSON|Unexpected/i);
	});
});

describe("formatJson / minifyJson", () => {
	it("format adds indentation", () => {
		assert.equal(formatJson('{"x":1}'), '{\n  "x": 1\n}');
	});
	it("minify removes whitespace", () => {
		assert.equal(minifyJson('{\n  "x": 1\n}'), '{"x":1}');
	});
});

describe("resolveUniqueFileName", () => {
	it("returns original when unique", () => {
		assert.equal(resolveUniqueFileName("a.json", ["b.json"]), "a.json");
	});
	it("appends suffix when duplicate", () => {
		assert.equal(resolveUniqueFileName("a.json", ["a.json"]), "a (1).json");
	});
});

describe("nextUntitledName", () => {
	it("starts at untitled-1", () => {
		assert.equal(nextUntitledName([]), "untitled-1.json");
	});
	it("skips existing untitled names", () => {
		assert.equal(nextUntitledName(["untitled-1.json"]), "untitled-2.json");
	});
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run:

```bash
npm test -- server/tests/jsonFile.test.ts
```

Expected: FAIL — module `jsonFile.ts` not found

- [ ] **Step 3: Implement jsonFile.ts**

Create `client/src/utils/jsonFile.ts`:

```typescript
import {JSON_PREVIEW_INLINE_LIMIT, parseJsonImportAsync} from "./jsonFormatAsync.ts";

export interface JsonEditorFile {
	id: string;
	name: string;
	content: string;
	updatedAt: number;
}

export function parseAndFormatJson(raw: string): string {
	const data = JSON.parse(raw.trim()) as unknown;
	return JSON.stringify(data, null, 2);
}

export function validateJson(raw: string): {ok: true} | {ok: false; error: string} {
	try {
		JSON.parse(raw.trim());
		return {ok: true};
	} catch (e) {
		const error = e instanceof Error ? e.message : String(e);
		return {ok: false, error};
	}
}

export function formatJson(content: string): string {
	return parseAndFormatJson(content);
}

export function minifyJson(content: string): string {
	const data = JSON.parse(content.trim()) as unknown;
	return JSON.stringify(data);
}

export function resolveUniqueFileName(name: string, existingNames: string[]): string {
	if (!existingNames.includes(name)) return name;
	const extMatch = name.match(/(\.json)$/i);
	const ext = extMatch ? extMatch[1] : "";
	const base = ext ? name.slice(0, -ext.length) : name;
	let n = 1;
	while (existingNames.includes(`${base} (${n})${ext}`)) n++;
	return `${base} (${n})${ext}`;
}

export function nextUntitledName(existingNames: string[]): string {
	let n = 1;
	while (existingNames.includes(`untitled-${n}.json`)) n++;
	return `untitled-${n}.json`;
}

export function createNewFile(existingNames: string[]): JsonEditorFile {
	const now = Date.now();
	return {
		id: crypto.randomUUID(),
		name: nextUntitledName(existingNames),
		content: "{}",
		updatedAt: now
	};
}

export function downloadJsonFile(filename: string, content: string): void {
	const blob = new Blob([content], {type: "application/json;charset=utf-8"});
	const url = URL.createObjectURL(blob);
	const anchor = document.createElement("a");
	anchor.href = url;
	anchor.download = filename.toLowerCase().endsWith(".json") ? filename : `${filename}.json`;
	anchor.click();
	URL.revokeObjectURL(url);
}

export function readFileAsText(file: File): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result ?? ""));
		reader.onerror = () => reject(reader.error ?? new Error("读取文件失败"));
		reader.readAsText(file);
	});
}

/** Small files: main thread; large files: Worker (see jsonFormatAsync). */
export async function parseImportJson(raw: string): Promise<string> {
	if (raw.length > JSON_PREVIEW_INLINE_LIMIT) {
		const {content} = await parseJsonImportAsync(raw);
		return content;
	}
	return parseAndFormatJson(raw);
}

export function isLargeJson(content: string): boolean {
	return content.length > JSON_PREVIEW_INLINE_LIMIT;
}
```

- [ ] **Step 4: Add temporary stub in jsonFormatAsync.ts so tests compile**

In `client/src/utils/jsonFormatAsync.ts`, add at bottom (Task 3 replaces with real impl):

```typescript
export function parseJsonImportAsync(_raw: string): Promise<{content: string}> {
	return Promise.reject(new Error("not implemented"));
}
```

- [ ] **Step 5: Run tests to verify they pass**

Run:

```bash
npm test -- server/tests/jsonFile.test.ts
```

Expected: PASS (all describe blocks)

- [ ] **Step 6: Commit**

```bash
git add client/src/utils/jsonFile.ts server/tests/jsonFile.test.ts client/src/utils/jsonFormatAsync.ts
git commit -m "feat(client): add jsonFile utilities with unit tests"
```

---

### Task 3: Extend JSON Worker for import mode

**Files:**
- Modify: `client/src/utils/jsonFormat.worker.ts`
- Modify: `client/src/utils/jsonFormatAsync.ts`

- [ ] **Step 1: Refactor worker with preview + import modes**

Replace `client/src/utils/jsonFormat.worker.ts` with:

```typescript
export interface JsonFormatWorkerPreviewIn {
	mode: "preview";
	raw: string;
	maxChars: number;
}

export interface JsonFormatWorkerImportIn {
	mode: "import";
	raw: string;
}

/** Backward compat for callers that omit mode */
export interface JsonFormatWorkerLegacyIn {
	raw: string;
	maxChars: number;
}

export type JsonFormatWorkerIn =
	| JsonFormatWorkerPreviewIn
	| JsonFormatWorkerImportIn
	| JsonFormatWorkerLegacyIn;

export interface JsonFormatWorkerOut {
	text: string;
	truncated: boolean;
}

export interface JsonImportWorkerOut {
	ok: true;
	content: string;
}

export interface JsonImportWorkerErrorOut {
	ok: false;
	error: string;
}

function runPreview(raw: string, maxChars: number): JsonFormatWorkerOut {
	const trimmed = raw.trim();
	try {
		const data = JSON.parse(trimmed) as unknown;
		if (data === null || typeof data !== "object") {
			const text = raw.length > maxChars ? `${raw.slice(0, maxChars)}\n…(已截断)` : raw;
			return {text, truncated: raw.length > maxChars};
		}
		const pretty = JSON.stringify(data, null, 2);
		if (pretty.length > maxChars) {
			return {text: `${pretty.slice(0, maxChars)}\n…(已截断预览)`, truncated: true};
		}
		return {text: pretty, truncated: false};
	} catch {
		const text = raw.length > maxChars ? `${raw.slice(0, maxChars)}\n…(已截断)` : raw;
		return {text, truncated: raw.length > maxChars};
	}
}

function runImport(raw: string): JsonImportWorkerOut | JsonImportWorkerErrorOut {
	try {
		const data = JSON.parse(raw.trim()) as unknown;
		return {ok: true, content: JSON.stringify(data, null, 2)};
	} catch (e) {
		const error = e instanceof Error ? e.message : String(e);
		return {ok: false, error};
	}
}

self.onmessage = (e: MessageEvent<JsonFormatWorkerIn>) => {
	const msg = e.data;
	if ("mode" in msg && msg.mode === "import") {
		self.postMessage(runImport(msg.raw));
		return;
	}
	const raw = msg.raw;
	const maxChars = msg.maxChars;
	self.postMessage(runPreview(raw, maxChars) satisfies JsonFormatWorkerOut);
};
```

- [ ] **Step 2: Update jsonFormatAsync.ts**

Replace stub `parseJsonImportAsync` and update `formatJsonPreviewAsync` to send explicit preview mode.

In `client/src/utils/jsonFormatAsync.ts`, change imports/types and add:

```typescript
import type {
	JsonFormatWorkerIn,
	JsonFormatWorkerOut,
	JsonImportWorkerErrorOut,
	JsonImportWorkerOut
} from "./jsonFormat.worker.ts";

// formatJsonPreviewAsync — change postMessage line to:
worker.postMessage({mode: "preview", raw, maxChars} satisfies JsonFormatWorkerIn);

export function parseJsonImportAsync(raw: string): Promise<{content: string}> {
	return new Promise((resolve, reject) => {
		const worker = new Worker(new URL("./jsonFormat.worker.ts", import.meta.url), {type: "module"});
		const cleanup = () => worker.terminate();
		worker.onmessage = (e: MessageEvent<JsonImportWorkerOut | JsonImportWorkerErrorOut>) => {
			cleanup();
			const data = e.data;
			if ("ok" in data && data.ok) {
				resolve({content: data.content});
				return;
			}
			if ("ok" in data && !data.ok) {
				reject(new Error(data.error));
				return;
			}
			reject(new Error("JSON 解析失败"));
		};
		worker.onerror = () => {
			cleanup();
			reject(new Error("JSON 解析失败"));
		};
		worker.postMessage({mode: "import", raw} satisfies JsonFormatWorkerIn);
	});
}
```

- [ ] **Step 3: Run existing tests + build client**

Run:

```bash
npm test -- server/tests/jsonFile.test.ts
npm run build --prefix client
```

Expected: tests PASS; client build succeeds

- [ ] **Step 4: Commit**

```bash
git add client/src/utils/jsonFormat.worker.ts client/src/utils/jsonFormatAsync.ts
git commit -m "feat(client): add Worker import mode for large JSON files"
```

---

### Task 4: IndexedDB storage layer

**Files:**
- Create: `client/src/utils/jsonEditorStorage.ts`

- [ ] **Step 1: Implement storage module**

Create `client/src/utils/jsonEditorStorage.ts`:

```typescript
import type {JsonEditorFile} from "./jsonFile.ts";

const DB_NAME = "node-tools-json-editor";
const DB_VERSION = 1;
const STORE_FILES = "files";
const STORE_META = "meta";
const META_ACTIVE_KEY = "activeFileId";

function openJsonEditorDb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(DB_NAME, DB_VERSION);
		request.onerror = () => reject(request.error ?? new Error("无法打开 IndexedDB"));
		request.onupgradeneeded = () => {
			const db = request.result;
			if (!db.objectStoreNames.contains(STORE_FILES)) {
				const files = db.createObjectStore(STORE_FILES, {keyPath: "id"});
				files.createIndex("updatedAt", "updatedAt", {unique: false});
			}
			if (!db.objectStoreNames.contains(STORE_META)) {
				db.createObjectStore(STORE_META, {keyPath: "key"});
			}
		};
		request.onsuccess = () => resolve(request.result);
	});
}

function txDone(tx: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		tx.oncomplete = () => resolve();
		tx.onerror = () => reject(tx.error ?? new Error("IndexedDB 事务失败"));
		tx.onabort = () => reject(tx.error ?? new Error("IndexedDB 事务已中止"));
	});
}

function isQuotaError(err: unknown): boolean {
	return err instanceof DOMException && err.name === "QuotaExceededError";
}

export async function listFiles(): Promise<JsonEditorFile[]> {
	const db = await openJsonEditorDb();
	const tx = db.transaction(STORE_FILES, "readonly");
	const store = tx.objectStore(STORE_FILES);
	const req = store.getAll();
	const files = await new Promise<JsonEditorFile[]>((resolve, reject) => {
		req.onsuccess = () => resolve(req.result as JsonEditorFile[]);
		req.onerror = () => reject(req.error);
	});
	await txDone(tx);
	db.close();
	return files.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function putFile(file: JsonEditorFile): Promise<void> {
	try {
		const db = await openJsonEditorDb();
		const tx = db.transaction(STORE_FILES, "readwrite");
		tx.objectStore(STORE_FILES).put(file);
		await txDone(tx);
		db.close();
	} catch (e) {
		if (isQuotaError(e)) {
			throw new Error("存储空间不足，请删除部分文件或导出后清理");
		}
		throw e;
	}
}

export async function deleteFile(id: string): Promise<void> {
	const db = await openJsonEditorDb();
	const tx = db.transaction(STORE_FILES, "readwrite");
	tx.objectStore(STORE_FILES).delete(id);
	await txDone(tx);
	db.close();
}

export async function getActiveFileId(): Promise<string | null> {
	const db = await openJsonEditorDb();
	const tx = db.transaction(STORE_META, "readonly");
	const req = tx.objectStore(STORE_META).get(META_ACTIVE_KEY);
	const row = await new Promise<{value: string | null} | undefined>((resolve, reject) => {
		req.onsuccess = () => resolve(req.result as {value: string | null} | undefined);
		req.onerror = () => reject(req.error);
	});
	await txDone(tx);
	db.close();
	return row?.value ?? null;
}

export async function setActiveFileId(id: string | null): Promise<void> {
	const db = await openJsonEditorDb();
	const tx = db.transaction(STORE_META, "readwrite");
	tx.objectStore(STORE_META).put({key: META_ACTIVE_KEY, value: id});
	await txDone(tx);
	db.close();
}

export async function clearAll(): Promise<void> {
	const db = await openJsonEditorDb();
	const tx = db.transaction([STORE_FILES, STORE_META], "readwrite");
	tx.objectStore(STORE_FILES).clear();
	tx.objectStore(STORE_META).clear();
	await txDone(tx);
	db.close();
}

export async function loadEditorState(): Promise<{
	files: JsonEditorFile[];
	activeFileId: string | null;
}> {
	try {
		const [files, activeFileId] = await Promise.all([listFiles(), getActiveFileId()]);
		if (activeFileId && !files.some((f) => f.id === activeFileId)) {
			return {files, activeFileId: files[0]?.id ?? null};
		}
		return {files, activeFileId};
	} catch (e) {
		console.warn("loadEditorState failed", e);
		return {files: [], activeFileId: null};
	}
}
```

- [ ] **Step 2: Build client**

Run:

```bash
npm run build --prefix client
```

Expected: PASS

- [ ] **Step 3: Commit**

```bash
git add client/src/utils/jsonEditorStorage.ts
git commit -m "feat(client): add IndexedDB storage for JSON editor"
```

---

### Task 5: JsonEditorPanel component

**Files:**
- Create: `client/src/components/jsonEditor/JsonEditorPanel.tsx`

- [ ] **Step 1: Create JsonEditorPanel**

Create `client/src/components/jsonEditor/JsonEditorPanel.tsx`:

```typescript
import {forwardRef, useEffect, useImperativeHandle, useRef, useState} from "react";
import {Alert, Button, Flex, Segmented, Space, Typography, message} from "antd";
import {
	CopyOutlined,
	DownloadOutlined,
	ShrinkOutlined,
	VerticalAlignMiddleOutlined
} from "@ant-design/icons";
import JSONEditor, {type JSONEditorMode, type ValidationError} from "jsoneditor";
import "jsoneditor/dist/jsoneditor.css";
import {
	downloadJsonFile,
	formatJson,
	isLargeJson,
	minifyJson,
	validateJson
} from "../../utils/jsonFile.ts";
import {JSON_PREVIEW_INLINE_LIMIT, parseJsonImportAsync} from "../../utils/jsonFormatAsync.ts";

export interface JsonEditorPanelHandle {
	getContent: () => string;
	setContent: (content: string) => void;
}

interface Props {
	fileId: string;
	fileName: string;
	initialContent: string;
	initialMode?: JSONEditorMode;
	onChange?: (content: string) => void;
}

const JsonEditorPanel = forwardRef<JsonEditorPanelHandle, Props>(function JsonEditorPanel(
	{fileId, fileName, initialContent, initialMode, onChange},
	ref
) {
	const containerRef = useRef<HTMLDivElement>(null);
	const editorRef = useRef<JSONEditor | null>(null);
	const [mode, setMode] = useState<JSONEditorMode>(initialMode ?? (isLargeJson(initialContent) ? "code" : "tree"));
	const [validationError, setValidationError] = useState("");

	useImperativeHandle(ref, () => ({
		getContent: () => {
			const editor = editorRef.current;
			if (!editor) return "";
			try {
				if (editor.getMode() === "code") {
					return editor.getText();
				}
				return JSON.stringify(editor.get(), null, 2);
			} catch {
				return editor.getText();
			}
		},
		setContent: (content: string) => {
			const editor = editorRef.current;
			if (!editor) return;
			try {
				editor.set(JSON.parse(content));
			} catch {
				editor.setText(content);
			}
		}
	}));

	useEffect(() => {
		if (!containerRef.current) return;
		const editor = new JSONEditor(containerRef.current, {
			mode,
			modes: ["tree", "code"],
			onChangeText: (text) => {
				setValidationError("");
				onChange?.(text);
			},
			onChangeJSON: () => {
				setValidationError("");
				onChange?.(editor.getText());
			},
			onValidationError: (errors: ValidationError[]) => {
				if (errors.length > 0) {
					setValidationError(errors.map((e) => e.message).join("; "));
				}
			}
		});
		try {
			editor.set(JSON.parse(initialContent));
		} catch {
			editor.setText(initialContent);
		}
		editorRef.current = editor;
		return () => {
			editor.destroy();
			editorRef.current = null;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps -- recreate when file changes
	}, [fileId]);

	const switchMode = (next: JSONEditorMode) => {
		setMode(next);
		editorRef.current?.setMode(next);
	};

	const runValidate = async () => {
		const content = editorRef.current ? (ref as React.RefObject<JsonEditorPanelHandle>).current?.getContent() ?? "" : "";
		if (content.length > JSON_PREVIEW_INLINE_LIMIT) {
			try {
				await parseJsonImportAsync(content);
				setValidationError("");
				message.success("JSON 合法");
			} catch (e) {
				const msg = e instanceof Error ? e.message : "JSON 不合法";
				setValidationError(msg);
				message.error(msg);
			}
			return;
		}
		const res = validateJson(content);
		if (res.ok) {
			setValidationError("");
			message.success("JSON 合法");
		} else {
			setValidationError(res.error);
			message.error(res.error);
		}
	};

	const applyTransform = (fn: (s: string) => string) => {
		try {
			const next = fn((ref as React.RefObject<JsonEditorPanelHandle>).current?.getContent() ?? "");
			(ref as React.RefObject<JsonEditorPanelHandle>).current?.setContent(next);
			onChange?.(next);
			setValidationError("");
		} catch (e) {
			const msg = e instanceof Error ? e.message : "操作失败";
			setValidationError(msg);
			message.error(msg);
		}
	};

	const handleCopy = async () => {
		const content = (ref as React.RefObject<JsonEditorPanelHandle>).current?.getContent() ?? "";
		try {
			await navigator.clipboard.writeText(content);
			message.success("已复制到剪贴板");
		} catch {
			message.error("复制失败");
		}
	};

	const handleExport = () => {
		const content = (ref as React.RefObject<JsonEditorPanelHandle>).current?.getContent() ?? "";
		downloadJsonFile(fileName, content);
	};

	return (
		<Flex vertical className="json-editor-panel flex-1" gap="small">
			<Flex align="center" justify="space-between" wrap="wrap" gap="small">
				<Typography.Text strong>{fileName}</Typography.Text>
				<Space wrap>
					<Segmented
						value={mode}
						onChange={(v) => switchMode(v as JSONEditorMode)}
						options={[
							{label: "树形", value: "tree"},
							{label: "文本", value: "code"}
						]}
					/>
					<Button onClick={() => void runValidate()}>校验</Button>
					<Button icon={<VerticalAlignMiddleOutlined />} onClick={() => applyTransform(formatJson)}>
						格式化
					</Button>
					<Button icon={<ShrinkOutlined />} onClick={() => applyTransform(minifyJson)}>
						压缩
					</Button>
					<Button icon={<CopyOutlined />} onClick={() => void handleCopy()}>
						复制
					</Button>
					<Button icon={<DownloadOutlined />} onClick={handleExport}>
						导出
					</Button>
				</Space>
			</Flex>
			{validationError && <Alert type="error" showIcon message={validationError} />}
			<div ref={containerRef} className="json-editor-container flex-1" />
		</Flex>
	);
});

export default JsonEditorPanel;
```

**Note for implementer:** Replace awkward `(ref as React.RefObject...)` in handlers with a local `panelRef` passed to `useImperativeHandle` and use `panelRef.current` in handlers instead:

```typescript
const panelRef = useRef<JsonEditorPanelHandle>(null);
// forwardRef uses panelRef internally via useImperativeHandle(panelRef, ...)
// handlers call panelRef.current?.getContent()
```

- [ ] **Step 2: Build client and fix TypeScript errors**

Run:

```bash
npm run build --prefix client
```

Expected: PASS (fix any jsoneditor type imports)

- [ ] **Step 3: Commit**

```bash
git add client/src/components/jsonEditor/JsonEditorPanel.tsx
git commit -m "feat(client): add JsonEditorPanel with jsoneditor wrapper"
```

---

### Task 6: FileListPanel component

**Files:**
- Create: `client/src/components/jsonEditor/FileListPanel.tsx`

- [ ] **Step 1: Create FileListPanel**

Create `client/src/components/jsonEditor/FileListPanel.tsx`:

```typescript
import {useRef, useState} from "react";
import {
	Button,
	Dropdown,
	Flex,
	Input,
	List,
	Modal,
	Space,
	Spin,
	Typography,
	type MenuProps
} from "antd";
import {
	DeleteOutlined,
	DownloadOutlined,
	EditOutlined,
	FileAddOutlined,
	UploadOutlined
} from "@ant-design/icons";
import type {JsonEditorFile} from "../../utils/jsonFile.ts";

interface Props {
	files: JsonEditorFile[];
	activeFileId: string | null;
	dirtyIds: Set<string>;
	importing: boolean;
	importLabel?: string;
	onSelect: (id: string) => void;
	onNew: () => void;
	onImportFiles: (files: FileList | File[]) => void;
	onRename: (id: string, name: string) => void;
	onDelete: (id: string) => void;
	onExport: (id: string) => void;
	onClearAll: () => void;
}

export default function FileListPanel({
	files,
	activeFileId,
	dirtyIds,
	importing,
	importLabel,
	onSelect,
	onNew,
	onImportFiles,
	onRename,
	onDelete,
	onExport,
	onClearAll
}: Props) {
	const inputRef = useRef<HTMLInputElement>(null);
	const [dragOver, setDragOver] = useState(false);
	const [renameId, setRenameId] = useState<string | null>(null);
	const [renameValue, setRenameValue] = useState("");

	const openRename = (file: JsonEditorFile) => {
		setRenameId(file.id);
		setRenameValue(file.name);
	};

	const submitRename = () => {
		if (renameId && renameValue.trim()) {
			onRename(renameId, renameValue.trim());
		}
		setRenameId(null);
	};

	const menuFor = (file: JsonEditorFile): MenuProps["items"] => [
		{key: "rename", icon: <EditOutlined />, label: "重命名", onClick: () => openRename(file)},
		{key: "export", icon: <DownloadOutlined />, label: "导出", onClick: () => onExport(file.id)},
		{
			key: "delete",
			icon: <DeleteOutlined />,
			label: "删除",
			danger: true,
			onClick: () => {
				Modal.confirm({
					title: `删除 ${file.name}？`,
					onOk: () => onDelete(file.id)
				});
			}
		}
	];

	return (
		<Flex
			vertical
			className={`json-editor-file-panel shrink-0${dragOver ? " json-editor-file-panel--drag" : ""}`}
			onDragOver={(e) => {
				e.preventDefault();
				setDragOver(true);
			}}
			onDragLeave={() => setDragOver(false)}
			onDrop={(e) => {
				e.preventDefault();
				setDragOver(false);
				if (e.dataTransfer.files.length > 0) {
					onImportFiles(e.dataTransfer.files);
				}
			}}
		>
			<Space orientation="vertical" style={{width: "100%"}} size="small">
				<Space wrap>
					<Button type="primary" icon={<FileAddOutlined />} onClick={onNew} disabled={importing}>
						新建
					</Button>
					<Button
						icon={<UploadOutlined />}
						disabled={importing}
						onClick={() => inputRef.current?.click()}
					>
						导入
					</Button>
					<input
						ref={inputRef}
						type="file"
						accept=".json,application/json"
						multiple
						hidden
						onChange={(e) => {
							if (e.target.files?.length) onImportFiles(e.target.files);
							e.target.value = "";
						}}
					/>
				</Space>
				{importing && (
					<Flex align="center" gap="small">
						<Spin size="small" />
						<Typography.Text type="secondary">{importLabel ?? "正在导入…"}</Typography.Text>
					</Flex>
				)}
				<Button type="link" danger disabled={files.length === 0 || importing} onClick={() => {
					Modal.confirm({
						title: "清空全部文件？",
						content: "此操作不可恢复",
						okType: "danger",
						onOk: onClearAll
					});
				}}>
					清空全部
				</Button>
			</Space>
			<List
				className="json-editor-file-list flex-1"
				dataSource={files}
				renderItem={(file) => (
					<List.Item
						className={file.id === activeFileId ? "json-editor-file-item active" : "json-editor-file-item"}
						onClick={() => onSelect(file.id)}
					>
						<Flex align="center" justify="space-between" style={{width: "100%"}}>
							<Space size="small">
								{dirtyIds.has(file.id) && (
									<span className="json-editor-dirty-dot" title="未保存" />
								)}
								<Typography.Text ellipsis style={{maxWidth: 180}}>
									{file.name}
								</Typography.Text>
							</Space>
							<Dropdown menu={{items: menuFor(file)}} trigger={["click"]}>
								<Button type="text" size="small" onClick={(e) => e.stopPropagation()}>
									⋯
								</Button>
							</Dropdown>
						</Flex>
					</List.Item>
				)}
			/>
			<Modal
				title="重命名"
				open={renameId !== null}
				onOk={submitRename}
				onCancel={() => setRenameId(null)}
			>
				<Input value={renameValue} onChange={(e) => setRenameValue(e.target.value)} onPressEnter={submitRename} />
			</Modal>
		</Flex>
	);
}
```

- [ ] **Step 2: Build client**

Run:

```bash
npm run build --prefix client
```

Expected: PASS

- [ ] **Step 3: Commit**

```bash
git add client/src/components/jsonEditor/FileListPanel.tsx
git commit -m "feat(client): add FileListPanel for JSON editor"
```

---

### Task 7: JsonEditorPage — wire state, import, persistence

**Files:**
- Create: `client/src/pages/JsonEditorPage.tsx`

- [ ] **Step 1: Create page component**

Create `client/src/pages/JsonEditorPage.tsx`:

```typescript
import {useCallback, useEffect, useRef, useState} from "react";
import {Button, Flex, Spin, Typography, message} from "antd";
import {ArrowLeftOutlined} from "@ant-design/icons";
import {Link} from "react-router-dom";
import FileListPanel from "../components/jsonEditor/FileListPanel.tsx";
import JsonEditorPanel, {type JsonEditorPanelHandle} from "../components/jsonEditor/JsonEditorPanel.tsx";
import {
	createNewFile,
	downloadJsonFile,
	isLargeJson,
	parseImportJson,
	resolveUniqueFileName,
	type JsonEditorFile
} from "../utils/jsonFile.ts";
import {
	clearAll,
	deleteFile,
	loadEditorState,
	putFile,
	setActiveFileId
} from "../utils/jsonEditorStorage.ts";

function useDebouncedCallback(fn: (file: JsonEditorFile) => void, ms: number) {
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	return useCallback(
		(file: JsonEditorFile) => {
			if (timer.current) clearTimeout(timer.current);
			timer.current = setTimeout(() => fn(file), ms);
		},
		[fn, ms]
	);
}

export default function JsonEditorPage() {
	const editorRef = useRef<JsonEditorPanelHandle>(null);
	const [loading, setLoading] = useState(true);
	const [files, setFiles] = useState<JsonEditorFile[]>([]);
	const [activeFileId, setActiveId] = useState<string | null>(null);
	const [dirtyIds, setDirtyIds] = useState<Set<string>>(new Set());
	const [importing, setImporting] = useState(false);
	const [importLabel, setImportLabel] = useState("");

	const activeFile = files.find((f) => f.id === activeFileId) ?? null;

	const persistFile = useCallback(async (file: JsonEditorFile) => {
		try {
			await putFile(file);
			setDirtyIds((prev) => {
				const next = new Set(prev);
				next.delete(file.id);
				return next;
			});
		} catch (e) {
			message.error(e instanceof Error ? e.message : "保存失败");
		}
	}, []);

	const debouncedPersist = useDebouncedCallback(persistFile, 300);

	useEffect(() => {
		void (async () => {
			const state = await loadEditorState();
			setFiles(state.files);
			setActiveId(state.activeFileId);
			setLoading(false);
		})();
	}, []);

	const flushActiveEditor = useCallback(async (): Promise<JsonEditorFile | null> => {
		if (!activeFile || !editorRef.current) return activeFile;
		const content = editorRef.current.getContent();
		const updated: JsonEditorFile = {...activeFile, content, updatedAt: Date.now()};
		setFiles((prev) => prev.map((f) => (f.id === updated.id ? updated : f)));
		await persistFile(updated);
		return updated;
	}, [activeFile, persistFile]);

	const activateFile = async (id: string) => {
		if (id === activeFileId) return;
		await flushActiveEditor();
		setActiveId(id);
		await setActiveFileId(id);
	};

	const handleNew = async () => {
		await flushActiveEditor();
		const names = files.map((f) => f.name);
		const file = createNewFile(names);
		try {
			await putFile(file);
			await setActiveFileId(file.id);
			setFiles((prev) => [file, ...prev]);
			setActiveId(file.id);
		} catch (e) {
			message.error(e instanceof Error ? e.message : "新建失败");
		}
	};

	const handleImportFiles = async (fileList: FileList | File[]) => {
		const arr = Array.from(fileList);
		if (arr.length === 0) return;
		setImporting(true);
		await flushActiveEditor();
		let names = files.map((f) => f.name);
		let lastImportedId: string | null = null;
		for (const file of arr) {
			setImportLabel(`正在解析 ${file.name}…`);
			try {
				const raw = await file.text();
				const content = await parseImportJson(raw);
				const name = resolveUniqueFileName(file.name, names);
				names = [...names, name];
				const item: JsonEditorFile = {
					id: crypto.randomUUID(),
					name,
					content,
					updatedAt: Date.now()
				};
				await putFile(item);
				lastImportedId = item.id;
				setFiles((prev) => [item, ...prev]);
			} catch {
				message.error(`无效的 JSON 文件：${file.name}`);
			}
		}
		if (lastImportedId) {
			setActiveId(lastImportedId);
			await setActiveFileId(lastImportedId);
		}
		setImporting(false);
		setImportLabel("");
	};

	const handleEditorChange = (content: string) => {
		if (!activeFile) return;
		const updated: JsonEditorFile = {...activeFile, content, updatedAt: Date.now()};
		setFiles((prev) => prev.map((f) => (f.id === updated.id ? updated : f)));
		setDirtyIds((prev) => new Set(prev).add(updated.id));
		debouncedPersist(updated);
	};

	const handleRename = async (id: string, name: string) => {
		const target = files.find((f) => f.id === id);
		if (!target) return;
		const unique = resolveUniqueFileName(name, files.filter((f) => f.id !== id).map((f) => f.name));
		const updated = {...target, name: unique, updatedAt: Date.now()};
		await persistFile(updated);
		setFiles((prev) => prev.map((f) => (f.id === id ? updated : f)));
	};

	const handleDelete = async (id: string) => {
		await deleteFile(id);
		const next = files.filter((f) => f.id !== id);
		setFiles(next);
		if (activeFileId === id) {
			const nextId = next[0]?.id ?? null;
			setActiveId(nextId);
			await setActiveFileId(nextId);
		}
	};

	const handleExport = async (id: string) => {
		let file = files.find((f) => f.id === id);
		if (file && id === activeFileId && editorRef.current) {
			file = {...file, content: editorRef.current.getContent()};
		}
		if (file) downloadJsonFile(file.name, file.content);
	};

	const handleClearAll = async () => {
		await clearAll();
		setFiles([]);
		setActiveId(null);
		setDirtyIds(new Set());
	};

	if (loading) {
		return (
			<Flex align="center" justify="center" style={{height: "100vh"}}>
				<Spin size="large" />
			</Flex>
		);
	}

	return (
		<div className="json-editor-page">
			<Flex align="center" gap="middle" className="json-editor-page-header shrink-0">
				<Link to="/">
					<Button icon={<ArrowLeftOutlined />}>返回</Button>
				</Link>
				<Typography.Title level={4} style={{margin: 0}}>
					JSON 编辑器
				</Typography.Title>
			</Flex>
			<Flex className="json-editor-page-body flex-1" gap="middle">
				<FileListPanel
					files={files}
					activeFileId={activeFileId}
					dirtyIds={dirtyIds}
					importing={importing}
					importLabel={importLabel}
					onSelect={(id) => void activateFile(id)}
					onNew={() => void handleNew()}
					onImportFiles={(list) => void handleImportFiles(list)}
					onRename={(id, name) => void handleRename(id, name)}
					onDelete={(id) => void handleDelete(id)}
					onExport={(id) => void handleExport(id)}
					onClearAll={() => void handleClearAll()}
				/>
				{activeFile ? (
					<JsonEditorPanel
						ref={editorRef}
						key={activeFile.id}
						fileId={activeFile.id}
						fileName={activeFile.name}
						initialContent={activeFile.content}
						initialMode={isLargeJson(activeFile.content) ? "code" : "tree"}
						onChange={handleEditorChange}
					/>
				) : (
					<Flex align="center" justify="center" className="flex-1">
						<Typography.Text type="secondary">请新建或导入 JSON 文件</Typography.Text>
					</Flex>
				)}
			</Flex>
		</div>
	);
}
```

- [ ] **Step 2: Build client**

Run:

```bash
npm run build --prefix client
```

Expected: PASS

- [ ] **Step 3: Commit**

```bash
git add client/src/pages/JsonEditorPage.tsx
git commit -m "feat(client): add JsonEditorPage with IndexedDB sync and import"
```

---

### Task 8: Routing, home entry, and dark theme styles

**Files:**
- Modify: `client/src/main.tsx`
- Modify: `client/src/pages/HomePage.tsx`
- Modify: `client/src/App.css`

- [ ] **Step 1: Register route**

In `client/src/main.tsx`, add import and route:

```typescript
import JsonEditorPage from './pages/JsonEditorPage'

// inside Routes:
<Route path="/json-editor" element={<JsonEditorPage />} />
```

- [ ] **Step 2: Add home menu card**

In `client/src/pages/HomePage.tsx`, import `EditOutlined` and add to `menuItems`:

```typescript
{
  path: '/json-editor',
  title: 'JSON 编辑器',
  description: '树形/文本双模式编辑，导入导出，IndexedDB 持久化',
  icon: EditOutlined,
},
```

- [ ] **Step 3: Add CSS to App.css**

Append to `client/src/App.css`:

```css
/* JSON 编辑器页 */
.json-editor-page {
  padding: 16px;
  height: 100vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.json-editor-page-body {
  min-height: 0;
}

.json-editor-file-panel {
  width: 280px;
  border: 1px solid #303030;
  border-radius: 6px;
  background: #1f1f1f;
  padding: 12px;
  min-height: 0;
  overflow: hidden;
}

.json-editor-file-panel--drag {
  border-color: #1677ff;
  box-shadow: 0 0 0 1px #1677ff;
}

.json-editor-file-list {
  margin-top: 12px;
  overflow: auto;
}

.json-editor-file-item {
  cursor: pointer;
  border-radius: 4px;
  padding: 4px 8px !important;
}

.json-editor-file-item.active {
  background: rgba(22, 119, 255, 0.15);
}

.json-editor-dirty-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #faad14;
}

.json-editor-panel {
  min-height: 0;
  border: 1px solid #303030;
  border-radius: 6px;
  background: #1f1f1f;
  padding: 12px;
}

.json-editor-container {
  min-height: 0;
}

.json-editor-container .jsoneditor {
  border: 1px solid #303030;
  background: #141414;
  color: rgba(255, 255, 255, 0.85);
}

.json-editor-container .jsoneditor-menu {
  background: #1f1f1f;
  border-bottom: 1px solid #303030;
}

.json-editor-container .ace-jsoneditor,
.json-editor-container textarea.jsoneditor-text {
  background: #141414 !important;
  color: rgba(255, 255, 255, 0.85) !important;
}

.json-editor-container .jsoneditor-tree {
  background: #141414;
  color: rgba(255, 255, 255, 0.85);
}
```

- [ ] **Step 4: Full build**

Run:

```bash
npm test
npm run build --prefix client
```

Expected: all tests PASS; client build PASS

- [ ] **Step 5: Commit**

```bash
git add client/src/main.tsx client/src/pages/HomePage.tsx client/src/App.css
git commit -m "feat(client): wire JSON editor route, home entry, and dark styles"
```

---

### Task 9: Manual verification

**Files:** none (browser QA)

- [ ] **Step 1: Start dev servers**

Run:

```bash
npm run dev
```

Open `http://localhost:5173/json-editor`

- [ ] **Step 2: Run manual checklist (spec §8)**

1. 新建 `{}` → 树形编辑字段 → 刷新 → 内容与选中文件恢复  
2. 导入 2 个合法 JSON + 1 个非法 `.json` → 非法被拒绝并 toast  
3. 导入 >96KB JSON → 显示「正在解析…」，UI 不卡死，默认文本模式  
4. 切换文件 → 两文件内容不互相覆盖  
5. 格式化 / 压缩 / 校验 / 复制 / 导出 对当前文件生效  
6. 重命名、删除、清空全部  
7. DevTools → Application → IndexedDB → `node-tools-json-editor` 可见 `files` / `meta`

- [ ] **Step 3: Final commit if any fixups**

```bash
git add -A
git commit -m "fix(client): address JSON editor QA findings"
```

(Skip commit if no changes needed.)

---

## Spec Coverage Self-Review

| Spec requirement | Task |
|------------------|------|
| `/json-editor` route + home card | Task 8 |
| Left file panel: new/import/drag, no search | Task 6 |
| Single active file | Task 7 |
| jsoneditor tree/code dual mode | Task 5 |
| Validate / format / minify / copy / export | Task 5 |
| IndexedDB persistence + debounce | Task 4, 7 |
| Worker import >96KB | Task 3 |
| Large file default code mode | Task 5, 7 |
| Rename / delete / clear all | Task 6, 7 |
| Quota error message | Task 4 |
| Dark theme Ant Design | Task 8 CSS |
| Pure frontend, no server API | N/A (no server tasks) |

**Placeholder scan:** No TBD/TODO in plan steps.

**Type consistency:** `JsonEditorFile` defined once in `jsonFile.ts`, imported by storage and components.
