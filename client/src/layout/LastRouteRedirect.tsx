import {Navigate} from "react-router-dom";
import {readLastRoute, toolDestination, type KeepAlivePath} from "./keepAlivePaths";

export function LastRouteRedirect({allowed}: {allowed: ReadonlySet<KeepAlivePath>}) {
	return <Navigate to={toolDestination(allowed, readLastRoute())} replace />;
}
