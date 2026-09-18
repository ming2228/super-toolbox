export function intendedVuCount(opts: {
	elapsedMs: number;
	rampSeconds: number;
	vuTarget: number;
}): number {
	const {elapsedMs, rampSeconds, vuTarget} = opts;
	if (rampSeconds <= 0) {
		return vuTarget;
	}
	if (elapsedMs === 0) {
		return 1;
	}
	const n = Math.ceil((vuTarget * elapsedMs) / (rampSeconds * 1000));
	return Math.min(vuTarget, Math.max(1, n));
}

export function shouldStop(opts: {
	elapsedMs: number;
	durationSeconds: number | null;
	completed: number;
	inFlight: number;
	maxRequests: number | null;
	stopRequested: boolean;
	activeVus: number;
	ramping: boolean;
}): boolean {
	const {
		elapsedMs,
		durationSeconds,
		completed,
		inFlight,
		maxRequests,
		stopRequested,
		activeVus,
		ramping,
	} = opts;

	if (stopRequested) {
		return true;
	}
	if (durationSeconds != null && elapsedMs >= durationSeconds * 1000) {
		return true;
	}
	if (maxRequests != null && completed + inFlight >= maxRequests) {
		return true;
	}
	if (activeVus === 0 && !ramping) {
		return true;
	}
	return false;
}

export function validateStart(opts: {
	stepCount: number;
	durationSeconds: number | null;
	maxRequests: number | null;
	vuTarget: number;
	brokenRefs: string[];
	blankManualUrls: boolean;
	alreadyRunning: boolean;
	hasFileFormItems?: boolean;
}): {ok: true} | {ok: false; statusCode: number; message: string} {
	if (opts.alreadyRunning) {
		return {ok: false, statusCode: 409, message: "已有压测在运行"};
	}
	if (opts.hasFileFormItems) {
		return {ok: false, statusCode: 400, message: "压测暂不支持文件表单字段"};
	}
	if (opts.stepCount <= 0) {
		return {ok: false, statusCode: 400, message: "请至少添加一个步骤"};
	}
	if (opts.durationSeconds == null && opts.maxRequests == null) {
		return {ok: false, statusCode: 400, message: "请设置持续时长或总请求数"};
	}
	if (opts.vuTarget <= 0) {
		return {ok: false, statusCode: 400, message: "并发必须大于 0"};
	}
	if (opts.brokenRefs.length > 0) {
		return {
			ok: false,
			statusCode: 400,
			message: "请求不存在：" + opts.brokenRefs.join(","),
		};
	}
	if (opts.blankManualUrls) {
		return {ok: false, statusCode: 400, message: "手填步骤 URL 不能为空"};
	}
	return {ok: true};
}
