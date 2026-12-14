declare global {
	interface Window {
		readonly nodeToolsDesktop?: true;
		readonly nodeToolsSession?: string;
		readonly nodeToolsMedia?: string;
	}
}

export function isDesktopApp(): boolean {
	return typeof window !== "undefined" && window.nodeToolsDesktop === true;
}

/** 开发走 Vite 代理、生产与页面同源，避免 localhost / 127.0.0.1 不一致导致跨域 */
export function apiUrl(path: string): string {
	const base = isDesktopApp() ? "" : import.meta.env.VITE_API_ORIGIN?.replace(/\/$/, "") ?? "";
	const p = path.startsWith("/") ? path : `/${path}`;
	return `${base}${p}`;
}
