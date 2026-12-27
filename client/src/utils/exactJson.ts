import {LosslessNumber, parse, stringify, type Reviver} from "lossless-json";

// Keep ordinary numbers native for the editor. Preserve any token that would change on a round-trip.
export const exactJson = {
	parse(text: string, reviver?: Reviver | null) {
		return parse(text, reviver, {
			parseNumber(token) {
				const value = Number(token);
				return Number.isFinite(value) && String(value) === token ? value : new LosslessNumber(token);
			},
			onDuplicateKey: ({newValue}) => newValue
		});
	},
	stringify
};
