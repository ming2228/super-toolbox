export const channels = {
	difference: "紫绿差值", red: "红通道", green: "绿通道", blue: "蓝通道",
	gray: "灰度", rgb: "彩色色阶", alpha: "透明度"
};

export type Levels = {channel: keyof typeof channels; black: number; white: number; invert: boolean};

export const defaultLevels: Levels = {channel: "difference", black: 124, white: 132, invert: false};

/** Operate on a copy of the input pixels. Neutral gray maps to 128 in the difference channel. */
export function enhancePixels(pixels: Uint8ClampedArray, {channel, black, white, invert}: Levels) {
	const gain = 255 / Math.max(1, white - black);
	const level = (v: number) => invert ? 255 - (v - black) * gain : (v - black) * gain;
	for (let i = 0; i < pixels.length; i += 4) {
		const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
		let value: number;
		switch (channel) {
			case "difference": value = 128 + (r + b) / 2 - g; break;
			case "red": value = r; break;
			case "green": value = g; break;
			case "blue": value = b; break;
			case "gray": value = 0.2126 * r + 0.7152 * g + 0.0722 * b; break;
			case "alpha": value = pixels[i + 3]; pixels[i + 3] = 255; break;
			case "rgb":
				pixels[i] = level(r);
				pixels[i + 1] = level(g);
				pixels[i + 2] = level(b);
				continue;
		}
		pixels[i] = pixels[i + 1] = pixels[i + 2] = level(value);
	}
}
