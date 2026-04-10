function randomStr(digit: number = 8) {
	const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
	let result = "";
	for (let i = 0; i < digit; i++) {
		result += chars.charAt(Math.floor(Math.random() * chars.length));
	}
	return result;
}

function randomFileName(prefix?: string) {
	prefix = ["string", "number", "boolean"].includes(typeof prefix) ? prefix + "" : "";
	prefix = prefix.length && ["-", "_"].includes(prefix[prefix.length - 1]) ? prefix : prefix ? prefix + "_" : "";

	return prefix + Date.now().toString() + "_" + randomStr(8);
}

export default {
	randomStr,
	randomFileName
};