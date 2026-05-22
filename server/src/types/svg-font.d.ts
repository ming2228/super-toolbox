declare module "svg2ttf" {
	interface Svg2ttfResult {
		buffer: ArrayBuffer;
	}

	function svg2ttf(
		svgFont: string,
		options?: {copyright?: string}
	): Svg2ttfResult;

	export default svg2ttf;
}

declare module "ttf2woff" {
	interface Ttf2woffResult {
		buffer: ArrayBuffer;
	}

	function ttf2woff(ttf: Buffer): Ttf2woffResult;

	export default ttf2woff;
}

declare module "ttf2woff2" {
	function ttf2woff2(ttf: Buffer): Buffer;

	export default ttf2woff2;
}
