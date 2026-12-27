import {isLosslessNumber, LosslessNumber, parse, stringify} from "lossless-json";
import {Decimal} from "../../../shared/precision.ts";

// A double's shortest decimal representation can hide significant integer digits.
export function scoreText(n: number): string {
	return Number.isInteger(n) ? String(BigInt(n)) : String(n);
}

export function checkedScore(input: unknown): number {
	if (typeof input !== "string" && typeof input !== "number" && !(input instanceof LosslessNumber)) {
		throw Error("Score 必须是数字或数字字符串");
	}
	const raw = String(input).trim();
	const n = Number(raw);
	if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw) || !Number.isFinite(n) ||
		(n === 0 && /[1-9]/.test(raw.split(/[eE]/)[0])) || !new Decimal(raw).eq(scoreText(n))) {
		throw Error("Score 仅支持双精度浮点数，请输入可保留原值的数字");
	}
	return n;
}

// Redis stores fields and members as bytes. Send plain strings across the HTTP
// boundary, including the original number tokens inside structured values.
function text(value: unknown): string {
	return typeof value === "string" ? value : stringify(value) ?? "";
}

export function redisCollection(type: "hash" | "set" | "list" | "zset", source: string) {
	const value = parse(source || (type === "hash" ? "{}" : "[]"), null, {
		onDuplicateKey: ({newValue}) => newValue
	});
	if (type === "hash") {
		if (!value || typeof value !== "object" || Array.isArray(value) || isLosslessNumber(value)) {
			throw Error("Hash 的初始值必须是 JSON 对象");
		}
		return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, text(v)]));
	}
	if (!Array.isArray(value)) throw Error("集合的初始值必须是 JSON 数组");
	if (type !== "zset") return value.map(text);
	return value.map(item => {
		if (!item || !Object.hasOwn(item, "member") || !Object.hasOwn(item, "score")) {
			throw Error("ZSet 每项都需要 member 和 score");
		}
		return {member: text(item.member), score: checkedScore(item.score)};
	});
}
