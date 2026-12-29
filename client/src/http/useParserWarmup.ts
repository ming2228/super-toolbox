import {browserParsing, preloadJava} from "../parsing/dispatch.ts";
import {useEffect} from "react";
import {apiUrl} from "./apiBase.ts";
import request from "./defaultInstance.ts";

// Only warm immutable native matchers. A failed speculative call must never
// interfere with conversion or diagnostics, including on an older server.
export function useParserWarmup(parser: "java" | "mysql") {
	useEffect(() => {
		const controller = new AbortController();
		const timer = setTimeout(() => {
			if (browserParsing()) {
				if (parser === "java") void preloadJava().catch(() => {});
				return;
			}
			void request.post(apiUrl("/codeConvert/warmup"), {parser}, {signal: controller.signal}).catch(() => {});
		}, 250);
		return () => {
			clearTimeout(timer);
			controller.abort();
		};
	}, [parser]);
}
