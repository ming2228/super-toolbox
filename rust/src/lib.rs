use serde::Deserialize;
#[cfg(target_arch = "wasm32")]
use wasm_bindgen::prelude::*;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageOps {
    pub trim: TrimOps,
    pub crop: Option<CropRect>,
    pub rotate_quarter_turns: u32,
    pub flip_h: bool,
    pub flip_v: bool,
    pub resize: ResizeOps,
    pub brightness: f64,
    pub contrast: f64,
    pub grayscale: bool,
    pub invert: bool,
    #[serde(default)]
    pub export: Option<ExportOps>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrimOps {
    pub enabled: bool,
    pub mode: TrimMode,
    pub tolerance: f64,
    pub sides: TrimSides,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TrimMode {
    Transparent,
    NearWhite,
    Corner,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrimSides {
    pub top: bool,
    pub bottom: bool,
    pub left: bool,
    pub right: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CropRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResizeOps {
    pub mode: ResizeMode,
    #[serde(default)]
    pub width: Option<f64>,
    #[serde(default)]
    pub height: Option<f64>,
    #[serde(default)]
    pub percent: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ResizeMode {
    None,
    Pixels,
    Percent,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExportOps {
    #[serde(default)]
    pub format: Option<String>,
    #[serde(default)]
    pub jpeg_quality: Option<f64>,
    #[serde(default)]
    pub webp_lossless: Option<bool>,
    #[serde(default)]
    pub webp_quality: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct PixelBuffer {
    pub data: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

fn empty_buffer() -> PixelBuffer {
    PixelBuffer {
        data: Vec::new(),
        width: 0,
        height: 0,
    }
}

fn get_pixel(src: &PixelBuffer, x: u32, y: u32) -> [u8; 4] {
    let i = ((y * src.width + x) * 4) as usize;
    [src.data[i], src.data[i + 1], src.data[i + 2], src.data[i + 3]]
}

fn set_pixel(dst: &mut PixelBuffer, x: u32, y: u32, r: u8, g: u8, b: u8, a: u8) {
    let i = ((y * dst.width + x) * 4) as usize;
    dst.data[i] = r;
    dst.data[i + 1] = g;
    dst.data[i + 2] = b;
    dst.data[i + 3] = a;
}

fn copy_rect(src: &PixelBuffer, x: u32, y: u32, width: u32, height: u32) -> PixelBuffer {
    if width < 1 || height < 1 {
        return empty_buffer();
    }
    let mut dst = PixelBuffer {
        data: vec![0; (width as usize) * (height as usize) * 4],
        width,
        height,
    };
    for dy in 0..height {
        for dx in 0..width {
            let [r, g, b, a] = get_pixel(src, x + dx, y + dy);
            set_pixel(&mut dst, dx, dy, r, g, b, a);
        }
    }
    dst
}

fn corner_average(src: &PixelBuffer) -> Option<[f64; 3]> {
    if src.width < 1 || src.height < 1 {
        return None;
    }
    let corners = [
        (0, 0),
        (src.width - 1, 0),
        (0, src.height - 1),
        (src.width - 1, src.height - 1),
    ];
    let mut r = 0.0;
    let mut g = 0.0;
    let mut b = 0.0;
    let mut n = 0.0;
    for (x, y) in corners {
        let p = get_pixel(src, x, y);
        if p[3] > 0 {
            r += f64::from(p[0]);
            g += f64::from(p[1]);
            b += f64::from(p[2]);
            n += 1.0;
        }
    }
    if n == 0.0 {
        None
    } else {
        Some([r / n, g / n, b / n])
    }
}

fn is_blank(
    src: &PixelBuffer,
    x: u32,
    y: u32,
    ops: &ImageOps,
    t: f64,
    avg: Option<[f64; 3]>,
) -> bool {
    let [r, g, b, a] = get_pixel(src, x, y);
    if ops.trim.mode == TrimMode::Transparent {
        return a == 0;
    }
    if ops.trim.mode == TrimMode::NearWhite {
        return 255.0 - f64::from(r) <= t && 255.0 - f64::from(g) <= t && 255.0 - f64::from(b) <= t;
    }
    match avg {
        None => false,
        Some(avg) => {
            (f64::from(r) - avg[0]).abs() <= t
                && (f64::from(g) - avg[1]).abs() <= t
                && (f64::from(b) - avg[2]).abs() <= t
        }
    }
}

fn trim_bounds(src: &PixelBuffer, ops: &ImageOps) -> (u32, u32, u32, u32) {
    let w = src.width;
    let h = src.height;
    let sides = &ops.trim.sides;
    if !ops.trim.enabled || w < 1 || h < 1 || (!sides.top && !sides.bottom && !sides.left && !sides.right)
    {
        return (0, 0, w, h);
    }

    let t = (ops.trim.tolerance / 100.0) * 255.0;
    let mut avg = None;
    if ops.trim.mode == TrimMode::Corner {
        avg = corner_average(src);
        if avg.is_none() {
            return (0, 0, w, h);
        }
    }

    let col_blank = |x: u32, y0: u32, y1: u32, avg: Option<[f64; 3]>| -> bool {
        for y in y0..=y1 {
            if !is_blank(src, x, y, ops, t, avg) {
                return false;
            }
        }
        true
    };
    let row_blank = |y: u32, x0: u32, x1: u32, avg: Option<[f64; 3]>| -> bool {
        for x in x0..=x1 {
            if !is_blank(src, x, y, ops, t, avg) {
                return false;
            }
        }
        true
    };

    let mut x0: i64 = 0;
    let mut x1: i64 = i64::from(w) - 1;
    let mut y0: i64 = 0;
    let mut y1: i64 = i64::from(h) - 1;
    if sides.left {
        while x0 <= x1 && col_blank(x0 as u32, y0 as u32, y1 as u32, avg) {
            x0 += 1;
        }
    }
    if sides.right {
        while x1 >= x0 && col_blank(x1 as u32, y0 as u32, y1 as u32, avg) {
            x1 -= 1;
        }
    }
    if sides.top {
        while y0 <= y1 && row_blank(y0 as u32, x0 as u32, x1 as u32, avg) {
            y0 += 1;
        }
    }
    if sides.bottom {
        while y1 >= y0 && row_blank(y1 as u32, x0 as u32, x1 as u32, avg) {
            y1 -= 1;
        }
    }

    if x0 > x1 || y0 > y1 {
        return (0, 0, 0, 0);
    }
    (
        x0 as u32,
        y0 as u32,
        (x1 - x0 + 1) as u32,
        (y1 - y0 + 1) as u32,
    )
}

fn nearest_resize(src: &PixelBuffer, dst_w: u32, dst_h: u32) -> PixelBuffer {
    if dst_w < 1 || dst_h < 1 || src.width < 1 || src.height < 1 {
        return empty_buffer();
    }
    let mut dst = PixelBuffer {
        data: vec![0; (dst_w as usize) * (dst_h as usize) * 4],
        width: dst_w,
        height: dst_h,
    };
    for y in 0..dst_h {
        let sy = (src.height - 1).min(js_floor_u32((f64::from(y) * f64::from(src.height)) / f64::from(dst_h)));
        for x in 0..dst_w {
            let sx = (src.width - 1).min(js_floor_u32((f64::from(x) * f64::from(src.width)) / f64::from(dst_w)));
            let [r, g, b, a] = get_pixel(src, sx, sy);
            set_pixel(&mut dst, x, y, r, g, b, a);
        }
    }
    dst
}

fn js_floor_u32(v: f64) -> u32 {
    v.floor() as u32
}

/// JS `Math.round`: nearest integer, ties toward +∞.
fn js_round(v: f64) -> f64 {
    (v + 0.5).floor()
}

fn rotate90_cw(src: &PixelBuffer) -> PixelBuffer {
    let w = src.width;
    let h = src.height;
    if w < 1 || h < 1 {
        return empty_buffer();
    }
    let mut dst = PixelBuffer {
        data: vec![0; (w as usize) * (h as usize) * 4],
        width: h,
        height: w,
    };
    for sy in 0..h {
        for sx in 0..w {
            let [r, g, b, a] = get_pixel(src, sx, sy);
            set_pixel(&mut dst, h - 1 - sy, sx, r, g, b, a);
        }
    }
    dst
}

fn apply_rotate(src: PixelBuffer, turns: u32) -> PixelBuffer {
    let mut cur = src;
    for _ in 0..turns {
        cur = rotate90_cw(&cur);
    }
    cur
}

fn apply_flip(src: PixelBuffer, flip_h: bool, flip_v: bool) -> PixelBuffer {
    if !flip_h && !flip_v {
        return src;
    }
    let w = src.width;
    let h = src.height;
    if w < 1 || h < 1 {
        return empty_buffer();
    }
    let mut dst = PixelBuffer {
        data: vec![0; (w as usize) * (h as usize) * 4],
        width: w,
        height: h,
    };
    for y in 0..h {
        let sy = if flip_v { h - 1 - y } else { y };
        for x in 0..w {
            let sx = if flip_h { w - 1 - x } else { x };
            let [r, g, b, a] = get_pixel(&src, sx, sy);
            set_pixel(&mut dst, x, y, r, g, b, a);
        }
    }
    dst
}

fn apply_crop(src: &PixelBuffer, crop: &CropRect) -> PixelBuffer {
    let x0 = 0.0_f64.max(f64::from(src.width).min(crop.x));
    let y0 = 0.0_f64.max(f64::from(src.height).min(crop.y));
    let x1 = 0.0_f64.max(f64::from(src.width).min(crop.x + crop.width));
    let y1 = 0.0_f64.max(f64::from(src.height).min(crop.y + crop.height));
    let x = x0.floor();
    let y = y0.floor();
    let width = x1.floor() - x;
    let height = y1.floor() - y;
    if width < 1.0 || height < 1.0 {
        return empty_buffer();
    }
    copy_rect(src, x as u32, y as u32, width as u32, height as u32)
}

fn apply_resize(src: PixelBuffer, resize: &ResizeOps) -> PixelBuffer {
    if resize.mode == ResizeMode::None {
        return src;
    }
    if src.width < 1 || src.height < 1 {
        return empty_buffer();
    }

    if resize.mode == ResizeMode::Percent {
        let Some(percent) = resize.percent else {
            return src;
        };
        let dst_w = 1.0_f64.max(js_round((f64::from(src.width) * percent) / 100.0)) as u32;
        let dst_h = 1.0_f64.max(js_round((f64::from(src.height) * percent) / 100.0)) as u32;
        return nearest_resize(&src, dst_w, dst_h);
    }

    let has_w = resize.width.is_some();
    let has_h = resize.height.is_some();
    if !has_w && !has_h {
        return src;
    }

    let (dst_w, dst_h) = if has_w && has_h {
        (resize.width.unwrap() as u32, resize.height.unwrap() as u32)
    } else if has_w {
        let dst_w = resize.width.unwrap();
        let dst_h = js_round((f64::from(src.height) * dst_w) / f64::from(src.width));
        (dst_w as u32, dst_h as u32)
    } else {
        let dst_h = resize.height.unwrap();
        let dst_w = js_round((f64::from(src.width) * dst_h) / f64::from(src.height));
        (dst_w as u32, dst_h as u32)
    };
    nearest_resize(&src, dst_w, dst_h)
}

/// Matches JS `Uint8ClampedArray` assignment (`ToUint8Clamp`).
fn clamp_u8(v: f64) -> u8 {
    if !v.is_finite() {
        return if v.is_sign_positive() && !v.is_nan() { 255 } else { 0 };
    }
    if v <= 0.0 {
        return 0;
    }
    if v >= 255.0 {
        return 255;
    }
    let f = v.floor();
    if f + 0.5 < v {
        return (f as u8).saturating_add(1);
    }
    if v < f + 0.5 {
        return f as u8;
    }
    let fi = f as u64;
    if fi % 2 == 0 {
        f as u8
    } else {
        (f as u8).saturating_add(1)
    }
}

fn apply_color(src: PixelBuffer, ops: &ImageOps) -> PixelBuffer {
    if ops.brightness == 0.0 && ops.contrast == 0.0 && !ops.grayscale && !ops.invert {
        return src;
    }
    if src.width < 1 || src.height < 1 {
        return src;
    }

    let mut dst = src;
    let add = (ops.brightness / 100.0) * 255.0;
    let f = (ops.contrast + 100.0) / 100.0;
    let data = &mut dst.data;
    let mut i = 0;
    while i < data.len() {
        let mut r = f64::from(data[i]) + add;
        let mut g = f64::from(data[i + 1]) + add;
        let mut b = f64::from(data[i + 2]) + add;
        r = (r - 128.0) * f + 128.0;
        g = (g - 128.0) * f + 128.0;
        b = (b - 128.0) * f + 128.0;
        data[i] = clamp_u8(r);
        data[i + 1] = clamp_u8(g);
        data[i + 2] = clamp_u8(b);
        r = f64::from(data[i]);
        g = f64::from(data[i + 1]);
        b = f64::from(data[i + 2]);
        if ops.grayscale {
            let y = 0.299 * r + 0.587 * g + 0.114 * b;
            r = y;
            g = y;
            b = y;
        }
        if ops.invert {
            r = 255.0 - r;
            g = 255.0 - g;
            b = 255.0 - b;
        }
        data[i] = clamp_u8(r);
        data[i + 1] = clamp_u8(g);
        data[i + 2] = clamp_u8(b);
        i += 4;
    }
    dst
}

pub fn apply_image_ops(src: PixelBuffer, ops: &ImageOps) -> PixelBuffer {
    let mut cur = src;

    let (bx, by, bw, bh) = trim_bounds(&cur, ops);
    if bw < 1 || bh < 1 {
        return empty_buffer();
    }
    if bw != cur.width || bh != cur.height || bx != 0 || by != 0 {
        cur = copy_rect(&cur, bx, by, bw, bh);
    }

    if let Some(ref crop) = ops.crop {
        cur = apply_crop(&cur, crop);
        if cur.width < 1 || cur.height < 1 {
            return empty_buffer();
        }
    }

    cur = apply_rotate(cur, ops.rotate_quarter_turns);
    cur = apply_flip(cur, ops.flip_h, ops.flip_v);
    cur = apply_resize(cur, &ops.resize);
    cur = apply_color(cur, ops);
    cur
}

fn expected_len(width: u32, height: u32) -> Option<usize> {
    (width as usize)
        .checked_mul(height as usize)?
        .checked_mul(4)
}

pub fn apply_ops_native(
    data: &[u8],
    width: u32,
    height: u32,
    ops_json: &str,
) -> Result<PixelBuffer, String> {
    let expected = expected_len(width, height).ok_or_else(|| "image dimensions overflow".to_string())?;
    if data.len() != expected {
        return Err(format!(
            "buffer length {} does not match {}x{} RGBA",
            data.len(),
            width,
            height
        ));
    }
    let ops: ImageOps = serde_json::from_str(ops_json).map_err(|e| e.to_string())?;
    Ok(apply_image_ops(
        PixelBuffer {
            data: data.to_vec(),
            width,
            height,
        },
        &ops,
    ))
}

#[cfg(target_arch = "wasm32")]
fn buffer_to_js(buf: PixelBuffer) -> Result<JsValue, JsValue> {
    let obj = js_sys::Object::new();
    let arr = js_sys::Uint8Array::from(buf.data.as_slice());
    js_sys::Reflect::set(&obj, &JsValue::from_str("data"), &arr)?;
    js_sys::Reflect::set(&obj, &JsValue::from_str("width"), &JsValue::from(buf.width))?;
    js_sys::Reflect::set(&obj, &JsValue::from_str("height"), &JsValue::from(buf.height))?;
    Ok(JsValue::from(obj))
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn apply_ops(data: &[u8], width: u32, height: u32, ops_json: &str) -> Result<JsValue, JsValue> {
    match apply_ops_native(data, width, height, ops_json) {
        Ok(buf) => buffer_to_js(buf),
        Err(err) => Err(JsValue::from_str(&err)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn default_ops_json() -> serde_json::Value {
        serde_json::json!({
            "trim": {
                "enabled": false,
                "mode": "transparent",
                "tolerance": 10,
                "sides": {"top": true, "bottom": true, "left": true, "right": true}
            },
            "crop": null,
            "rotateQuarterTurns": 0,
            "flipH": false,
            "flipV": false,
            "resize": {"mode": "none"},
            "brightness": 0,
            "contrast": 0,
            "grayscale": false,
            "invert": false,
            "export": {
                "format": "png",
                "jpegQuality": 100,
                "webpLossless": true,
                "webpQuality": 100
            }
        })
    }

    fn ops_json(patch: fn(&mut serde_json::Value)) -> String {
        let mut v = default_ops_json();
        patch(&mut v);
        v.to_string()
    }

    #[test]
    fn trims_only_selected_transparent_sides() {
        // 3x2: left column transparent, rest red
        let data = [
            0, 0, 0, 0, 255, 0, 0, 255, 255, 0, 0, 255, 0, 0, 0, 0, 255, 0, 0, 255, 255, 0, 0, 255,
        ];
        let json = ops_json(|o| {
            o["trim"]["enabled"] = serde_json::json!(true);
            o["trim"]["mode"] = serde_json::json!("transparent");
            o["trim"]["sides"] = serde_json::json!({
                "top": false, "bottom": false, "left": true, "right": false
            });
        });
        let out = apply_ops_native(&data, 3, 2, &json).expect("apply");
        assert_eq!(out.width, 2);
        assert_eq!(out.height, 2);
        assert_eq!(out.data[0], 255);
    }

    #[test]
    fn invert_100_to_155() {
        let data = [100, 100, 100, 255];
        let json = ops_json(|o| {
            o["invert"] = serde_json::json!(true);
        });
        let out = apply_ops_native(&data, 1, 1, &json).expect("apply");
        assert_eq!(out.data[0], 155);
    }
}
