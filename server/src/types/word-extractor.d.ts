declare module "word-extractor" {
	interface Document {
		getBody(): string;
		getFootnotes(): string;
		getEndnotes(): string;
		getHeaders(options?: {includeFooters?: boolean}): string;
		getAnnotations(): string;
		getTextboxes(options?: {includeHeadersAndFooters?: boolean; includeBody?: boolean}): string;
	}

	export default class WordExtractor {
		extract(input: string | Buffer): Promise<Document>;
	}
}
