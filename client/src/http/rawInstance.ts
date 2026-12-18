import {accountSession} from "./accountSession.ts";
import axios from "axios";

// Binary responses and multipart requests must retain the raw Axios response.
const raw = axios.create();
raw.interceptors.request.use(config => {
	const token = typeof window !== "undefined" && window.nodeToolsSession;
	if (token && new URL(raw.getUri(config), window.location.href).origin === window.location.origin) {
		config.headers.set("X-Node-Tools-Desktop", token);
		if (accountSession) config.headers.set("X-Node-Tools-Account", accountSession);
	}
	return config;
});
export default raw;
