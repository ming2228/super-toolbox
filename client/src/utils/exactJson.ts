import {LosslessNumber, parse, stringify, type Reviver} from "lossless-json";

// Keep ordinary numbers native for the editor. Preserve any token that would change on a round-trip.
export const exactJson = {
	parse(text: string, reviver?: Reviver | null, requireUniqueKeys=false) {
		return parse(text, reviver, {
			parseNumber(token) {
				const value = Number(token);
				return Number.isFinite(value) && String(value) === token ? value : new LosslessNumber(token);
			},
			onDuplicateKey: ({newValue}) => {
				if (requireUniqueKeys) throw new Error("存在重复字段名，请在文本视图中修改，以免丢失数据");
				return newValue;
			}
		});
	},
	stringify
};
