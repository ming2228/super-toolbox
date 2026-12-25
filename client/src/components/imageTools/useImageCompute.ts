import {useEffect, useState} from "react";
import type {ApplyImageOpsFn} from "../../utils/imageToolsCompute.ts";
import {createWorkerApply} from "../../utils/imageToolsRuntime.ts";

/** One shared processing worker for all image projects on this page. */
export function useImageCompute() {
	const [apply, setApply] = useState<ApplyImageOpsFn | null>(null);
	const [error, setError] = useState("");
	useEffect(() => {
		try {
			const worker = new Worker(new URL("../../workers/imageTools.worker.ts", import.meta.url), {type: "module"});
			const workerApply = createWorkerApply(worker);
			setApply(() => workerApply);
			return () => worker.terminate();
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : "图片处理初始化失败");
		}
	}, []);
	return {apply, error};
}
