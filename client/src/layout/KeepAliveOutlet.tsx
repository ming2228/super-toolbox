import {useEffect, useRef} from "react";
import {KeepAlivePane} from "./KeepAlivePane";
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
		<>
			{[...visitedRef.current].map((path) => {
				if (!allowed.has(path)) return null;
				const Page = KEEP_ALIVE_PAGES[path];
				return (
					<KeepAlivePane key={path} active={path === matched}>
						<Page />
					</KeepAlivePane>
				);
			})}
		</>
	);
}
