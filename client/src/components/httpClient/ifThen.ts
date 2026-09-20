import type {HttpIfThen} from "../../http/httpClient.ts";

export function ifThenSelectOptions(allowFail: boolean): {value: HttpIfThen; label: string}[] {
	const options: {value: HttpIfThen; label: string}[] = [{value: "skipRest", label: "跳过后续"}];
	if (allowFail) options.push({value: "fail", label: "视为失败"});
	return options;
}

export function coerceIfThen(then: HttpIfThen, allowFail: boolean): HttpIfThen {
	if (!allowFail && then === "fail") return "skipRest";
	return then;
}
