const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^@\s/]+)@/gi;

export function redactGitText(text: string): string {
	return text.replace(URL_USERINFO, "$1$2:***@");
}
