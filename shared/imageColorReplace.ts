export type ColorReplacementRule = {from: string; to: string};
export type ColorReplaceSettings = {tolerance: number; rules: ColorReplacementRule[]};
export type ColorPixelBuffer = {data: Uint8ClampedArray; width: number; height: number};
export type ImagePalette = {colors: {color: string; share: number}[]; truncated: boolean; sampled: boolean};
export const MAX_COLOR_REPLACE_RULES = 24;

export function createColorReplaceSettings(): ColorReplaceSettings {return {tolerance: 0, rules: []};}

export function validateColorReplaceSettings(input: unknown): ColorReplaceSettings {
 if (input === undefined) return createColorReplaceSettings();
 if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('颜色替换参数必须是对象');
 const value = input as Record<string, unknown>;
 const tolerance = value.tolerance === undefined ? 0 : value.tolerance;
 if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance < 0 || tolerance > 100) throw new Error('替换颜色容差必须为 0～100');
 const rules = value.rules === undefined ? [] : value.rules;
 if (!Array.isArray(rules) || rules.length > MAX_COLOR_REPLACE_RULES) throw new Error('颜色替换最多支持 24 组规则');
 const used = new Set<string>();
 return {tolerance, rules: rules.map(rule => {
  if (!rule || typeof rule !== 'object' || typeof rule.from !== 'string' || typeof rule.to !== 'string' ||
   !/^#[0-9a-f]{6}$/i.test(rule.from) || !/^#[0-9a-f]{6}$/i.test(rule.to)) throw new Error('原色和目标色必须为六位 HEX 颜色');
  const from = rule.from.toLowerCase(), to = rule.to.toLowerCase();
  if (used.has(from)) throw new Error('同一种原色只能设置一条替换规则');
  used.add(from); return {from, to};
 })};
}

const channels = (hex: string) => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
export const rgbHex = (r: number, g: number, b: number) => '#' + [r,g,b].map(value => value.toString(16).padStart(2, '0')).join('');

/** Rules match the original pixel once. Alpha stays untouched, including antialiased edges. */
export function replaceImageColors(source: ColorPixelBuffer, input: ColorReplaceSettings): ColorPixelBuffer {
 const settings = validateColorReplaceSettings(input);
 if (!settings.rules.some(rule => rule.from !== rule.to)) return source;
 const rules = settings.rules.map(rule => ({from: channels(rule.from), to: channels(rule.to)}));
 const tolerance = settings.tolerance / 100 * 255;
 const data = new Uint8ClampedArray(source.data);
 for (let offset = 0; offset < data.length; offset += 4) {
  if (!source.data[offset + 3]) continue;
  const r = source.data[offset], g = source.data[offset + 1], b = source.data[offset + 2];
  let nearest: number[] | undefined, distance = Infinity;
  for (const rule of rules) {
   const dr = Math.abs(r - rule.from[0]), dg = Math.abs(g - rule.from[1]), db = Math.abs(b - rule.from[2]);
   if (Math.max(dr, dg, db) > tolerance) continue;
   const squared = dr*dr + dg*dg + db*db;
   if (squared < distance) {distance = squared; nearest = rule.to;}
  }
  if (nearest) {data[offset] = nearest[0]; data[offset + 1] = nearest[1]; data[offset + 2] = nearest[2];}
 }
 return {...source, data};
}

/** Count RGB independently of alpha. Sampling is over visible pixels so small transparent icons are retained. */
export function extractImagePalette(source: ColorPixelBuffer): ImagePalette {
 let visible = 0;
 for (let index = 3; index < source.data.length; index += 4) if (source.data[index]) visible++;
 const stride = Math.max(1, Math.ceil(visible / 200000));
 const histogram = new Map<number, number>();
 let index = 0, weight = 0;
 for (let offset = 0; offset < source.data.length; offset += 4) {
  const alpha = source.data[offset + 3];
  if (!alpha || index++ % stride) continue;
  const key = source.data[offset] * 65536 + source.data[offset + 1] * 256 + source.data[offset + 2];
  histogram.set(key, (histogram.get(key) ?? 0) + alpha); weight += alpha;
 }
 const colors = [...histogram].sort((a,b) => b[1] - a[1] || a[0] - b[0]).slice(0, MAX_COLOR_REPLACE_RULES)
  .map(([key, count]) => ({color: rgbHex(key >> 16, key >> 8 & 255, key & 255), share: count / weight}));
 return {colors, truncated: histogram.size > MAX_COLOR_REPLACE_RULES, sampled: stride > 1};
}

export function rulesFromPalette(palette: ImagePalette, existing: ColorReplacementRule[] = []): ColorReplacementRule[] {
 return palette.colors.map(({color}) => ({from: color, to: existing.find(rule => rule.from.toLowerCase() === color)?.to ?? color}));
}
