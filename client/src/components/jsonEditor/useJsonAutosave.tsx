import {useEffect, useMemo, useRef, useSyncExternalStore} from "react";
import {Button, Flex, Tooltip, Typography} from "antd";
import {useKeepAliveActive} from "../../layout/keepAliveActive.ts";
import {guardDraft} from "../../utils/draftGuard.ts";
import {JsonAutosave} from "../../utils/jsonAutosave.ts";

const labels = {
	saved:"已保存",editing:"编辑中",saving:"保存中",invalid:"格式错误，已暂停保存",failed:"保存失败"
};

export type LocalSave = {
	dirty:boolean;
	writing:boolean;
	save?:()=>void;
};

// For local documents this queue only validates edits and stages in-memory patches.
// Only the explicit save action has access to the original-file writer.
export function useJsonAutosave(id:string | undefined, write:()=>Promise<void>, syncInput:()=>void, local?:LocalSave, beforeFlush?:()=>void) {
	const active = useKeepAliveActive();
	const handler = useRef({id,write,syncInput,local,beforeFlush});
	handler.current = {id,write,syncInput,local,beforeFlush};
	const queue = useMemo(() => new JsonAutosave(async () => {
		if (handler.current.id === id) await handler.current.write();
	},() => {
		if (handler.current.id === id) handler.current.syncInput();
	},() => {
		if(handler.current.id===id) handler.current.beforeFlush?.();
	}),[id]);
	const state = useSyncExternalStore(queue.subscribe,queue.snapshot);

	useEffect(() => queue.reset,[queue]);
	useEffect(() => guardDraft(() => queue.snapshot().phase !== "saved"),[queue]);
	useEffect(() => {
		if (!id || !active) return;
		const save = (event:KeyboardEvent) => {
			if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey ||
				event.key.toLowerCase() !== "s" || event.isComposing) return;
			event.preventDefault();
			event.stopPropagation();
			if (event.repeat || handler.current.id !== id || document.querySelector(".ant-modal-wrap:not([style*='display: none'])")) return;
			// Tree and table cells commit on blur. Keyboard saves keep focus
			// in the cell unless we finish that edit before flushing the queue.
			const cell = document.activeElement;
			if (cell instanceof HTMLElement && cell.isContentEditable &&
				cell.closest(".jse-tree-mode, .jse-table-mode")) cell.blur();
			const manual = handler.current.local;
			if (manual) manual.save?.();
			else void queue.flush().catch(()=>{});
		};
		window.addEventListener("keydown",save,true);
		return () => window.removeEventListener("keydown",save,true);
	},[id,active,queue]);

	const failed = state.phase === "failed";
	const invalid = state.phase === "invalid";
	const pending = local && (local.dirty || state.phase!=="saved");
	const label = !local ? labels[state.phase] : local.writing ? "保存中" : invalid ? "格式错误，未保存" :
		failed ? "未保存，无法更新草稿" : pending ? "未保存" : local.save ? "已保存" : "本地预览";
	const status = <Flex align="center" gap={4} className={failed || invalid ? "" : "json-save-progress"} data-testid="json-save-status" role="status">
		<Tooltip title={state.detail ?? (local && !local.save ? "请导出文件或上传云端" : "Ctrl + S / ⌘ + S 保存")}>
			<Typography.Text type={failed ? "danger" : invalid || pending ? "warning" :
				state.phase === "saved" ? "success" : "secondary"}>{label}</Typography.Text>
		</Tooltip>
		{!local && failed && <Button size="small" onClick={()=>void queue.flush().catch(()=>{})}>重试保存</Button>}
	</Flex>;
	const saving = local ? local.writing : state.phase === "saving";
	// After the queue drains, local edits may still need an explicit disk write.
	const canSave = !saving && !invalid && (local
		? !!local.save && (local.dirty || !!state.buffered)
		: state.phase === "editing" || failed);
	return {queue,status,saving,canSave,buffered:!!state.buffered};
}
