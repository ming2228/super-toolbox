import {useEffect, useMemo, useRef, useSyncExternalStore} from "react";
import {Button, Flex, Tooltip, Typography} from "antd";
import {useKeepAliveActive} from "../../layout/keepAliveActive.ts";
import {JsonAutosave} from "../../utils/jsonAutosave.ts";

const labels = {
	saved:"已保存",editing:"编辑中",saving:"保存中",invalid:"格式错误，已暂停保存",failed:"保存失败"
};

export function useJsonAutosave(id:string | undefined, write:()=>Promise<void>, syncInput:()=>void) {
	const active = useKeepAliveActive();
	const handler = useRef({id,write,syncInput});
	handler.current = {id,write,syncInput};
	const queue = useMemo(() => new JsonAutosave(async () => {
		if (handler.current.id === id) await handler.current.write();
	},() => {
		if (handler.current.id === id) handler.current.syncInput();
	}),[id]);
	const state = useSyncExternalStore(queue.subscribe,queue.snapshot);

	useEffect(() => queue.reset,[queue]);
	useEffect(() => {
		if (!id || !active) return;
		const save = (event:KeyboardEvent) => {
			if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey ||
				event.key.toLowerCase() !== "s" || event.isComposing) return;
			event.preventDefault();
			event.stopPropagation();
			if (!event.repeat) void queue.flush().catch(()=>{});
		};
		window.addEventListener("keydown",save,true);
		return () => window.removeEventListener("keydown",save,true);
	},[id,active,queue]);

	const failed = state.phase === "failed";
	const status = <Flex align="center" gap={4} data-testid="json-save-status" role="status">
		<Tooltip title={state.detail ?? "Ctrl + S 立即保存"}>
			<Typography.Text type={failed ? "danger" : state.phase === "invalid" ? "warning" :
				state.phase === "saved" ? "success" : "secondary"}>{labels[state.phase]}</Typography.Text>
		</Tooltip>
		{failed && <Button size="small" onClick={()=>void queue.flush().catch(()=>{})}>重试保存</Button>}
	</Flex>;
	return {queue,status,saving:state.phase === "saving"};
}
