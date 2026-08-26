import {useEffect, useRef} from "react";
import {useLocation} from "react-router-dom";
import {KeepAlivePane} from "./KeepAlivePane";
import {KEEP_ALIVE_PAGES} from "./keepAlivePages";
import {matchKeepAlivePath, writeLastRoute, type KeepAlivePath} from "./keepAlivePaths";

export function KeepAliveOutlet() {
	const {pathname} = useLocation();
	const matched = matchKeepAlivePath(pathname);
	const visitedRef = useRef<Set<KeepAlivePath>>(new Set());

	if (matched && !visitedRef.current.has(matched)) {
		visitedRef.current.add(matched);
	}

	useEffect(() => {
		if (matched) writeLastRoute(matched);
	}, [matched]);

	if (!matched) return null;

	return (
		<>
			{[...visitedRef.current].map((path) => {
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
