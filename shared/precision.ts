import DecimalBase from "decimal.js";
import {isNumber, isLosslessNumber, parse, type Replacer, type Reviver} from "lossless-json";

// decimal.js clones normally share the library prototype. Give the script
// family its own prototype so clones stay numeric without changing host code.
const arithmetic = Object.create(DecimalBase.prototype) as DecimalBase;

// decimal.js calls its own public methods with unrounded intermediate values.
// Check only the outer call, before the library changes its internal flags.
let calculating = false;
// decimal.js assigns its private constructor to every instance, including
// intermediate results. Keep that link private and expose the matching proxy.
const bases = new WeakMap<DecimalBase, DecimalBase.Constructor>();
const constructors = new WeakMap<DecimalBase.Constructor, DecimalBase.Constructor>();
Object.defineProperty(arithmetic, "constructor", {
	set(this: DecimalBase, base: DecimalBase.Constructor) { bases.set(this, base); },
	get(this: DecimalBase): DecimalBase.Constructor {
		const base = bases.get(this);
		return base ? calculating ? base : constructors.get(base)! : Decimal;
	}
});

function calculate<T>(operation: () => T): T {
	calculating = true;
	try { return operation(); }
	finally { calculating = false; }
}

function rejectUnderflow() {
	throw new RangeError("运算结果超出 Decimal 范围");
}

// decimal.js can round a term in a series to zero before the final result
// is rounded. Keep the caller's precision and rounding, but use the library's
// full exponent range for intermediate terms. Never mutate the caller's clone.
const exponentLimit = 9e15;
function workingConstructor(ctor: DecimalBase.Constructor) {
	if (ctor.minE === -exponentLimit && ctor.maxE === exponentLimit) return ctor;
	return DecimalBase.clone({...ctor, minE: -exponentLimit, maxE: exponentLimit});
}

// Retry ambiguous zeros on a private constructor without the exponent cutoff.
// Exact cancellation and a zero remainder must stay valid.
function zeroAtFullRange(ctor: DecimalBase.Constructor, name: "sum" | "mod", values: DecimalBase.Value[]) {
	const wide = DecimalBase.clone({...ctor});
	Object.assign(wide, {minE: -Infinity});
	return Reflect.apply(wide[name], wide, values).isZero();
}

function checkedConstructor(base: DecimalBase.Constructor): DecimalBase.Constructor {
	Object.defineProperty(base, "prototype", {value: arithmetic});
	const clone = base.clone;
	base.clone = config => checkedConstructor(clone.call(base, config));

	// Other statics delegate directly to the checked instance methods.
	for (const name of ["sum", "hypot", "atan2"] as const) {
		const operation = base[name];
		Object.defineProperty(base, name, {value: (...values: DecimalBase.Value[]) => {
			const args = values.map(value => checkedValue(base, value));
			const work = workingConstructor(base);
			const computed: DecimalBase = calculate(() => Reflect.apply(operation, work, args));
			const result = work === base ? computed : new base(computed);
			if (result.isZero()) {
				const exact = name === "sum" ? zeroAtFullRange(base, name, args)
					: name === "hypot" ? args.every(value => value.isZero()) : args[0].isZero();
				if (!exact) rejectUnderflow();
			}
			return result;
		}});
	}

	const proxy = new Proxy(base, {
		construct: (target, [value]) => checkedValue(target, value),
		apply: (target, _, [value]) => checkedValue(target, value)
	});
	constructors.set(base, proxy);
	return proxy;
}

// Arithmetic rounds to 80 significant digits by default. Construction and
// serialization keep the complete input.
export const Decimal = checkedConstructor(DecimalBase.clone({precision: 80}));
const compoundOperations = new Set([
	"pow", "log", "exp", "ln", "sin", "cos", "tan", "asin", "acos", "atan",
	"sinh", "cosh", "tanh", "asinh", "acosh", "atanh", "sqrt", "cbrt"
]);
for (const [name, alias] of [
	["times","mul"], ["div","dividedBy"], ["plus","add"], ["minus","sub"],
	["eq","equals"], ["cmp","comparedTo"], ["gt","greaterThan"], ["gte","greaterThanOrEqualTo"],
	["lt","lessThan"], ["lte","lessThanOrEqualTo"], ["clamp","clampedTo"],
	["divToInt","dividedToIntegerBy"], ["mod","modulo"], ["pow","toPower"], ["log","logarithm"],
	["toNearest"], ["toFraction"], ["exp","naturalExponential"], ["ln","naturalLogarithm"],
	["sin","sine"], ["cos","cosine"], ["tan","tangent"], ["asin","inverseSine"],
	["acos","inverseCosine"], ["atan","inverseTangent"], ["sinh","hyperbolicSine"],
	["cosh","hyperbolicCosine"], ["tanh","hyperbolicTangent"], ["asinh","inverseHyperbolicSine"],
	["acosh","inverseHyperbolicCosine"], ["atanh","inverseHyperbolicTangent"],
	["sqrt","squareRoot"], ["cbrt","cubeRoot"]
] as const) {
	const operation: Function = DecimalBase.prototype[name];
	function checked(this: DecimalBase, ...args: DecimalBase.Value[]) {
		if (calculating) return Reflect.apply(operation, this, args);
		const ctor = bases.get(this)!;
		const count = name === "clamp" ? 2 : 1;
		for (let i = 0; i < count; i++) {
			if (args[i] != null) args[i] = checkedValue(ctor, args[i]);
		}
		const work = compoundOperations.has(name) ? workingConstructor(ctor) : ctor;
		const computed = calculate(() => Reflect.apply(operation, work === ctor ? this : new work(this), args));
		const result = work === ctor ? computed : new ctor(computed);
		if (result instanceof Decimal && result.isZero()) {
			const right = args[0] as DecimalBase;
			switch (name) {
				case "times": if (!this.isZero() && !right.isZero()) rejectUnderflow(); break;
				case "plus": if (!this.eq(right.neg())) rejectUnderflow(); break;
				case "minus": if (!this.eq(right)) rejectUnderflow(); break;
				case "mod": if (!zeroAtFullRange(ctor, name, [this, right])) rejectUnderflow(); break;
				case "log": case "ln": case "acos": case "acosh":
					if (!this.eq(1)) rejectUnderflow();
					break;
				case "exp": case "cos": case "cosh":
					if (this.isFinite()) rejectUnderflow();
					break;
				case "clamp": case "divToInt": case "toNearest": break;
				default: if (!this.isZero() && this.isFinite()) rejectUnderflow();
			}
		}
		return result;
	}
	Object.defineProperty(arithmetic, name, {value: checked});
	if (alias) Object.defineProperty(arithmetic, alias, {value: checked});
}
const nativeStringify = JSON.stringify;
const literals = new WeakMap<DecimalBase, string>();

function checkNumber(value: number) {
	if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
		throw new RangeError("数字超出安全范围，请使用 BigInt 整数字面量或 decimal(字符串)");
	}
}

function checkedValue(ctor: DecimalBase.Constructor, value: DecimalBase.Value) {
	if (typeof value === "number") checkNumber(value);
	const result = new ctor(value);
	const underflow = result.isZero() && (typeof value === "string"
		? /[1-9]/.test(value.split(/[eE]/)[0])
		: typeof value === "object" ? !value.isZero() : value !== 0 && value !== 0n);
	if (!result.isFinite() || underflow) throw new RangeError("数字超出 Decimal 范围");
	return result;
}

export function decimal(value: DecimalBase.Value) {
	return new Decimal(value);
}

function parseNumber(token: string) {
	const n = Number(token);
	if (/^-?\d+$/.test(token)) return Number.isSafeInteger(n) ? n : BigInt(token);
	if (String(n) === token && (!Number.isInteger(n) || Number.isSafeInteger(n))) return n;
	const exact = decimal(token);
	// Ordinary inputs such as 1.00 and 1e-2 retain native JS arithmetic.
	if (Number.isFinite(n) && (!Number.isInteger(n) || Number.isSafeInteger(n)) && exact.eq(String(n))) return n;
	literals.set(exact, token);
	return exact;
}

export function parseExact(text: string, reviver?: Reviver | null): unknown {
	const root = parse(String(text), undefined, {
		parseNumber, onDuplicateKey: ({newValue}) => newValue
	});
	if (typeof reviver !== "function") return root;

	// lossless-json traverses custom numeric objects. Keep Decimal internals
	// out of user callbacks while visiting JSON properties in post-order.
	const visit = (holder: object, key: string): unknown => {
		const value = Reflect.get(holder, key);
		if (value !== null && typeof value === "object" && !(value instanceof Decimal)) {
			const update = (name: string) => {
				const next = visit(value, name);
				if (next === undefined) Reflect.deleteProperty(value, name);
				else Reflect.defineProperty(value, name, {value: next, writable: true, enumerable: true, configurable: true});
			};
			if (Array.isArray(value)) {
				const length = value.length;
				for (let i = 0; i < length; i++) update(String(i));
			} else {
				for (const name of Object.keys(value)) update(name);
			}
		}
		return reviver.call(holder, key, value);
	};
	return visit({"": root}, "");
}

export function stringifyExact(value: unknown, replacer?: Replacer | null, space?: number | string): string | undefined {
	// Run toJSON(key) once, before the replacer. Decimal's default toJSON
	// converts it to a string, so keep those values numeric until encoding.
	const properties = Array.isArray(replacer) ? [...new Set(replacer
		.filter((item:unknown) => typeof item === "string" || typeof item === "number" ||
			item instanceof String || item instanceof Number).map(String))] : undefined;
	const gap = typeof space === "string" ? space.slice(0, 10) : " ".repeat(Math.min(10, Math.max(0, space ?? 0)));
	const active = new Set<object>();
	function encode(holder: object, key: string, indent: string): string | undefined {
		let item: unknown = Reflect.get(holder, key);
		if (item !== null && (typeof item === "object" || typeof item === "function" || typeof item === "bigint")) {
			const method = (item as {toJSON?: unknown}).toJSON;
			if (typeof method === "function" && !(item instanceof Decimal && method === Decimal.prototype.toJSON)) {
				item = method.call(item, key);
			}
		}
		if (typeof replacer === "function") item = replacer.call(holder, key, item);
		if (item instanceof Decimal) {
			if (!item.isFinite()) throw new RangeError("Decimal 结果不是有限数字");
			const token = literals.get(item) ?? item.toString();
			if (!isNumber(token)) throw new RangeError("无效的 Decimal 结果");
			return token;
		}
		if (isLosslessNumber(item)) return item.toString();
		if (item instanceof Number) item = Number(item);
		if (item instanceof String) item = String(item);
		if (item instanceof Boolean) item = item.valueOf();
		if (typeof item === "number") checkNumber(item);
		if (typeof item === "bigint") return String(item);
		if (typeof item === "function") return undefined;
		if (item === null || typeof item !== "object") return nativeStringify(item);

		if (active.has(item)) throw new TypeError("Converting circular structure to JSON");
		active.add(item);
		const array = Array.isArray(item) ? item : undefined;
		const child = indent + gap;
		const parts: string[] = [];
		if (array) {
			const length = array.length;
			for (let i = 0; i < length; i++) parts.push(encode(array, String(i), child) ?? "null");
		} else {
			for (const name of properties ?? Object.keys(item)) {
				const text = encode(item, name, child);
				if (text !== undefined) parts.push(nativeStringify(name) + (gap ? ": " : ":") + text);
			}
		}
		active.delete(item);
		const body = gap && parts.length ? "\n" + child + parts.join(",\n" + child) + "\n" + indent : parts.join(",");
		return array ? "[" + body + "]" : "{" + body + "}";
	}
	return encode({"": value}, "", "");
}

// Only install in the disposable script realm, never the main page or the host runtime.
export function installPrecision() {
	Object.assign(globalThis, {Decimal, decimal});
	Object.assign(globalThis.JSON, {parse: parseExact, stringify: stringifyExact});
}
