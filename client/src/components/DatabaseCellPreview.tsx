import {useEffect, useLayoutEffect, useRef, useState} from "react";
import {App, Button} from "antd";
import {normalizeDatabaseCellValue} from "../../../shared/databaseCellValues.ts";
import {databaseUpdateDeniedMessage, type DatabaseCell, type DatabaseEditColumn} from "../../../shared/databaseManager.ts";
import {databaseCellText} from "./databaseColumnFilter.tsx";

export type LoadDatabaseCellText = (id: string, signal: AbortSignal) => Promise<AppClient.Result<{text: string}>>;

export default function DatabaseCellPreview({value, loadText, draft, busy, columnType, onDraft, updateDenied}: {
	value: DatabaseCell; loadText: LoadDatabaseCellText; draft?: string | null; busy?: boolean;
	columnType?: DatabaseEditColumn; onDraft?: (value?: string) => void; updateDenied?: boolean;
}) {
	const {message, notification} = App.useApp();
	const contentRef = useRef<HTMLTextAreaElement>(null);
	const truncated = typeof value === "object" && value?.kind === "truncated";
	const textId = truncated ? value.textId : undefined;
	const [loaded, setLoaded] = useState<{id: string; text?: string; error?: string}>();
	const [retry, setRetry] = useState(0);
	const result = loaded && loaded.id === textId ? loaded : undefined;
	const editable = Boolean(onDraft) && (!truncated || result?.text !== undefined) && !(typeof value === "object" && value?.kind === "binary");
	const text = draft !== undefined ? draft ?? "" : result?.text ?? (truncated ? value.text : value === null && editable ? "" : databaseCellText(value));
	const change = (valueToSave: string) => {
		const original = result?.text ?? value;
		const normalized = typeof original === "string" ? original.replace(/\r\n?/g, "\n") : original;
		onDraft?.(valueToSave === normalized ? undefined : valueToSave);
	};

	useLayoutEffect(() => {
		const input = contentRef.current;
		if (!input) return;
		input.style.height = "0px";
		input.style.height = `${input.scrollHeight}px`;
	}, [text]);

	useEffect(() => {
		if (!textId) return;
		const request = new AbortController();
		void loadText(textId, request.signal).then((response) => {
			if (request.signal.aborted) return;
			setLoaded(response.success ? {id: textId, text: response.result.text} : {id: textId, error: response.message});
		});
		return () => request.abort();
	}, [textId, loadText, retry]);

	useEffect(() => {
		const content = contentRef.current;
		if (!content) return;
		// The virtual list also listens for wheel events. Let overflowing text scroll on its own.
		const scrollText = (event: WheelEvent) => {
			if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && content.scrollHeight > content.clientHeight) {
				event.stopPropagation();
			}
		};
		content.addEventListener("wheel", scrollText, {passive: true});
		return () => content.removeEventListener("wheel", scrollText);
	}, []);

	return <div className="database-cell-preview" role="region" aria-label="展开的单元格内容">
		<textarea className="database-cell-preview-text" ref={contentRef} autoFocus rows={1} readOnly={!editable || busy} value={text}
			aria-label="单元格内容" placeholder={draft === null || (draft === undefined && value === null) ? "NULL" : "（空字符串）"} spellCheck={false}
			onChange={(event) => change(event.target.value)}
			onPaste={(event) => {
				if (!busy && updateDenied) {
					event.preventDefault();
					notification.warning({key: databaseUpdateDeniedMessage, title: databaseUpdateDeniedMessage, placement: "topRight"});
					return;
				}
				if (!editable || busy || !columnType) return;
				event.preventDefault();
				const input = event.currentTarget;
				const pasted = event.clipboardData.getData("text/plain");
				const next = input.value.slice(0, input.selectionStart) + pasted + input.value.slice(input.selectionEnd);
				const parsed = normalizeDatabaseCellValue(columnType, next);
				if (typeof parsed !== "string") void message.error("粘贴值不合法");
				else change(parsed);
			}} />
		{truncated && result?.text === undefined && <div className="database-cell-preview-note" role="status">
			{textId ? result?.error ?? "正在加载完整内容…" : "完整内容未保存在缓存中，当前显示预览。"}
			{result?.error && <Button type="link" size="small" onClick={() => {
				setLoaded(undefined);
				setRetry((count) => count + 1);
			}}>重试</Button>}
		</div>}
	</div>;
}
