import {Navigate} from "react-router-dom";
import {readLastRoute} from "./keepAlivePaths";

export function LastRouteRedirect() {
	return <Navigate to={readLastRoute()} replace />;
}
