export const newPasswordRule = {
	required: true,
	pattern: /^[^\p{White_Space}\uFEFF]{8,128}$/u,
	message: "请输入 8 至 128 个字符，不能包含空白字符",
};

// Match the server's eq_ignore_ascii_case without folding non-ASCII usernames.
export function sameAccountName(first: string, second: string) {
	const normalize = (name: string) => name.trim().replace(/[A-Z]/g, letter => letter.toLowerCase());
	return normalize(first) === normalize(second);
}
