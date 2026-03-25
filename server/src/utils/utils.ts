function randomStr(digit: number = 8) {
	const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
	let result = "";
	for (let i = 0; i < digit; i++) {
		result += chars.charAt(Math.floor(Math.random() * chars.length));
	}
	return result;
}

function randomFileName() {
	return Date.now().toString() + "_" + randomStr(8);
}

export default {
	randomStr,
	randomFileName
};