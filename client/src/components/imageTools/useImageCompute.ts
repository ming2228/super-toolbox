import {useEffect, useState} from "react";
import {message} from "antd";
import {createImageComputeScheduler, type ApplyImageOpsFn} from "../../utils/imageToolsCompute.ts";
import {createWasmApply, createWorkerApply} from "../../utils/imageToolsRuntime.ts";

/** One shared processing worker for all image projects on this page. */
export function useImageCompute() {
	const [apply, setApply] = useState<ApplyImageOpsFn | null>(null);
	const [error, setError] = useState("");
	useEffect(() => {
		let disposed = false;
		const worker = new Worker(new URL("../../workers/imageTools.worker.ts", import.meta.url), {type: "module"});
		const workerApply = createWorkerApply(worker);
		void createWasmApply().then(wasmApply => {
			if (!disposed) setApply(() => createImageComputeScheduler({wasmApply, workerApply,
				onFallback: () => message.warning("已改用后台计算")}).apply);
		}).catch(reason => {if (!disposed) setError(reason instanceof Error ? reason.message : "图片处理初始化失败");});
		return () => {disposed = true; worker.terminate();};
	}, []);
	return {apply, error};
}
