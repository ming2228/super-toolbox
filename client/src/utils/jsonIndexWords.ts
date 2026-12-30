export function decodeIndex(encoded:string) {
	const raw = atob(encoded);
	if (raw.length % 4) throw Error("无效的 JSON 成员索引");
	const words = new Uint32Array(raw.length/4);
	for (let i = 0; i < raw.length; i += 4) {
		words[i/4] = raw.charCodeAt(i) | raw.charCodeAt(i+1)<<8 | raw.charCodeAt(i+2)<<16 | raw.charCodeAt(i+3)<<24;
	}
	return words;
}
