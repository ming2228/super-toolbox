import {useEffect, useRef} from "react";
import {KeepAlivePane} from "./KeepAlivePane";
import {JsonExportProvider} from "../utils/useJsonExportImport.ts";
import {KEEP_ALIVE_PAGES} from "./keepAlivePages";
import {writeLastRoute, type KeepAlivePath} from "./keepAlivePaths";

export function KeepAliveOutlet({matched, allowed}: {matched: KeepAlivePath | null; allowed: ReadonlySet<KeepAlivePath>}) {
	const visitedRef = useRef<Set<KeepAlivePath>>(new Set());

	if (matched && allowed.has(matched)) {
		visitedRef.current.add(matched);
	}

	useEffect(() => {
		if (matched && allowed.has(matched)) writeLastRoute(matched);
	}, [matched, allowed]);

	return (
		<JsonExportProvider allowed={allowed.has("/json-editor")}>
			{[...visitedRef.current].map((path) => {
				if (!allowed.has(path)) return null;
				const Page = KEEP_ALIVE_PAGES[path];
				return (
					<KeepAlivePane key={path} active={path === matched}>
						<Page />
					</KeepAlivePane>
				);
			})}
		</JsonExportProvider>
	);
}
