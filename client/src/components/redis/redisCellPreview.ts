const VALUE_PREVIEW_LEN = 120;

export function previewCellText(val: string): string {
	if (val.length <= VALUE_PREVIEW_LEN) return val;
	return `${val.slice(0, VALUE_PREVIEW_LEN)}…`;
}
