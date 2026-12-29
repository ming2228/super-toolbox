use super::settings::{Crop, Replacement, Resize, Settings, EDGE, PIXELS, RULE_LIMIT};
use super::{imageops, json, HashMap, Res, RgbaImage, Value};

pub(super) fn preview(img: &RgbaImage) -> Value {
    let (width, height) = img.dimensions();
    let scale = (256. / width.max(height) as f64).min(1.);
    let w = (width as f64 * scale).round().max(1.) as u32;
    let h = (height as f64 * scale).round().max(1.) as u32;
    let mut data = Vec::with_capacity((w * h * 4) as usize);
    for y in 0..h {
        for x in 0..w {
            data.extend_from_slice(&img.get_pixel(x * width / w, y * height / h).0);
        }
    }

    // Sample visible pixels only. Alpha is the weight, not part of the RGB key.
    let visible = img.pixels().filter(|p| p[3] != 0);
    let stride = visible.clone().count().div_ceil(200_000).max(1);
    let mut histogram = HashMap::new();
    let mut total = 0u32;
    for p in visible.step_by(stride) {
        let key = u32::from_be_bytes([0, p[0], p[1], p[2]]);
        *histogram.entry(key).or_insert(0u32) += p[3] as u32;
        total += p[3] as u32;
    }
    let mut entries: Vec<_> = histogram.into_iter().collect();
    let truncated = entries.len() > RULE_LIMIT;
    entries.sort_unstable_by_key(|&(key, count)| (std::cmp::Reverse(count), key));
    let colors:Vec<_>=entries.into_iter().take(RULE_LIMIT).map(|(key,count)|
        json!({"color":format!("#{key:06x}"), "share":count as f64/total as f64})
    ).collect();
    json!({"palette":{"colors":colors,"truncated":truncated,"sampled":stride>1},
        "preview":{"width":w,"height":h,"data":data}})
}

fn replace(img: &mut RgbaImage, cfg: &Replacement) {
    if cfg.rules.iter().all(|(from, to)| from == to) {
        return;
    }
    for p in img.pixels_mut().filter(|p| p[3] != 0) {
        let mut best = u32::MAX;
        let mut target = None;
        for (from, to) in &cfg.rules {
            let dr = p[0].abs_diff(from[0]);
            let dg = p[1].abs_diff(from[1]);
            let db = p[2].abs_diff(from[2]);
            if dr.max(dg).max(db) > cfg.tolerance {
                continue;
            }
            let distance = (dr as u32).pow(2) + (dg as u32).pow(2) + (db as u32).pow(2);
            if distance < best {
                best = distance;
                target = Some(to);
                if best == 0 {
                    break;
                }
            }
        }
        if let Some(rgb) = target {
            p.0[..3].copy_from_slice(rgb);
        }
    }
}

#[derive(Debug, PartialEq)]
struct Rect {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
}

fn bounds(img: &RgbaImage, c: &Crop) -> Res<Rect> {
    let (width, height) = img.dimensions();
    let (mut x, mut y, mut right, mut bottom) = (0, 0, width, height);
    if c.mode == "free" {
        let scale = |n: u32| if c.percent { n as f64 / 100. } else { 1. };
        x = (c.x * scale(width)).floor() as u32;
        y = (c.y * scale(height)).floor() as u32;
        right = width.min(((c.x + c.width) * scale(width)).ceil() as u32);
        bottom = height.min(((c.y + c.height) * scale(height)).ceil() as u32);
        if right <= x || bottom <= y {
            return Err("裁切区域在图片范围外".into());
        }
    } else if matches!(c.mode, "transparent" | "color") {
        let blank = |x, y| {
            let p = img.get_pixel(x, y);
            if c.mode == "transparent" {
                return p[3] == 0;
            }
            (p[3] == 0 && c.color[3] == 0)
                || p.0
                    .iter()
                    .zip(c.color)
                    .all(|(&a, b)| a.abs_diff(b) <= c.tolerance)
        };
        while c.left && x < right && (y..bottom).all(|i| blank(x, i)) {
            x += 1;
        }
        while c.right && x < right && (y..bottom).all(|i| blank(right - 1, i)) {
            right -= 1;
        }
        while c.top && y < bottom && (x..right).all(|i| blank(i, y)) {
            y += 1;
        }
        while c.bottom && y < bottom && (x..right).all(|i| blank(i, bottom - 1)) {
            bottom -= 1;
        }
        if x == right || y == bottom {
            return Err("裁切后没有剩余图片".into());
        }
    }
    Ok(Rect {
        x,
        y,
        width: right - x,
        height: bottom - y,
    })
}

fn offset(space: u32, align: &str, value: u32) -> i64 {
    match align {
        "start" => 0,
        "end" => space.into(),
        "offset" => space.min(value).into(),
        _ => space.div_ceil(2).into(),
    }
}

fn layout(src: &Rect, r: &Resize) -> Res<(u32, u32, u32, u32)> {
    let sx = r.width as f64 / src.width as f64;
    let sy = r.height as f64 / src.height as f64;
    let scale = match r.mode {
        "width" => sx,
        "height" => sy,
        "padWidth" => sx.min(1.),
        "padHeight" => sy.min(1.),
        "padBoth" => sx.min(sy).min(1.),
        _ => 1.,
    };
    let iw = (src.width as f64 * scale).round().max(1.) as u32;
    let ih = (src.height as f64 * scale).round().max(1.) as u32;
    let w = if matches!(r.mode, "padWidth" | "padBoth") {
        r.width
    } else {
        iw
    };
    let h = if matches!(r.mode, "padHeight" | "padBoth") {
        r.height
    } else {
        ih
    };
    if w > EDGE || h > EDGE || w * h > PIXELS {
        return Err("图片尺寸超限：单边最多16384像素，总像素最多3200万".into());
    }
    Ok((w, h, iw, ih))
}

pub(super) fn render(mut img: RgbaImage, cfg: &Settings) -> Res<RgbaImage> {
    let rect = bounds(&img, &cfg.crop)?;
    let r = &cfg.resize;
    let (w, h, iw, ih) = layout(&rect, r)?;
    replace(&mut img, &cfg.replacement);
    let part = imageops::crop_imm(&img, rect.x, rect.y, rect.width, rect.height);
    let scaled = imageops::resize(&*part, iw, ih, imageops::FilterType::Lanczos3);
    let mut output = RgbaImage::from_pixel(w, h, cfg.background);
    imageops::overlay(
        &mut output,
        &scaled,
        offset(w - iw, r.align_x, r.x),
        offset(h - ih, r.align_y, r.y),
    );
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::super::settings::validate;
    use super::*;
    use image::Rgba;

    #[test]
    fn drafts_and_invalid_settings() {
        let cfg =
            validate(&json!({"colorReplace":{"tolerance":-1},"resize":{"mode":"width"}})).unwrap();
        assert_eq!(cfg.resize.mode, "none");
        assert_eq!(cfg.quality, 95);
        assert_eq!(cfg.matte, Rgba([255; 4]));
        for v in [
            json!(null),
            json!({"crop":null}),
            json!({"crop":{"sides":{"left":0}}}),
            json!({"resize":{"axisCrop":{"mode":"free"}}}),
            json!({"resize":{"alignX":"left"}}),
            json!({"format":"gif"}),
            json!({"background":"#+12345"}),
            json!({"quality":0}),
            json!({"crop":{"width":1.1}}),
            json!({"operation":"colorReplace"}),
            json!({"operation":"colorReplace","colorReplace":{"rules":[
                {"from":"#aabbcc","to":"#111111"},{"from":"#AABBCC","to":"#222222"}]}}),
        ] {
            assert!(validate(&v).is_err(), "{v}");
        }
    }

    #[test]
    fn percentage_crop_rounds_outwards_and_clips() {
        let img = RgbaImage::new(11, 9);
        let cfg =
            validate(&json!({"crop":{"mode":"free","unit":"percent","x":25,"y":50,"width":50}}))
                .unwrap();
        assert_eq!(
            bounds(&img, &cfg.crop).unwrap(),
            Rect {
                x: 2,
                y: 4,
                width: 7,
                height: 5
            }
        );
        let cfg = validate(&json!({"crop":{"mode":"free","x":11}})).unwrap();
        assert_eq!(bounds(&img, &cfg.crop).unwrap_err(), "裁切区域在图片范围外");
    }

    #[test]
    fn padding_trims_only_the_other_axis_and_clamps_offsets() {
        let mut img = RgbaImage::new(3, 3);
        let cfg = |mode: &str| {
            validate(&json!({"operation":"resize","resize":{"mode":mode,
            "width":6,"height":6,"alignX":"offset","x":9,"axisCrop":{"mode":"transparent"}}}))
            .unwrap()
        };
        let width = cfg("padWidth");
        assert_eq!(bounds(&img, &width.crop).unwrap_err(), "裁切后没有剩余图片");
        let red = Rgba([255, 0, 0, 255]);
        img.put_pixel(1, 1, red);
        let a = render(img.clone(), &width).unwrap();
        assert_eq!(a.dimensions(), (6, 1));
        assert_eq!(*a.get_pixel(4, 0), red);
        let b = render(img, &cfg("padHeight")).unwrap();
        assert_eq!(b.dimensions(), (1, 6));
        assert_eq!(*b.get_pixel(0, 3), red);
    }

    #[test]
    fn color_trim_respects_alpha_and_sides() {
        let mut img = RgbaImage::from_pixel(3, 2, Rgba([230, 255, 255, 255]));
        img.put_pixel(1, 1, Rgba([255, 255, 255, 229]));
        let cfg = validate(&json!({"crop":{"mode":"color","sides":{"left":false}}})).unwrap();
        assert_eq!(
            bounds(&img, &cfg.crop).unwrap(),
            Rect {
                x: 0,
                y: 1,
                width: 2,
                height: 1
            }
        );
    }

    #[test]
    fn scale_and_pixel_limits() {
        let cfg = |mode: &str, w: u32, h: u32| {
            validate(&json!({"operation":"resize","resize":{"mode":mode,"width":w,"height":h}}))
                .unwrap()
                .resize
        };
        let rect = Rect {
            x: 0,
            y: 0,
            width: 400,
            height: 200,
        };
        assert_eq!(
            layout(&rect, &cfg("height", 1, 400)).unwrap(),
            (800, 400, 800, 400)
        );
        assert_eq!(
            layout(&rect, &cfg("padBoth", 100, 100)).unwrap(),
            (100, 100, 100, 50)
        );
        assert!(layout(&rect, &cfg("height", 1, 16384)).is_err());
        assert!(layout(&rect, &cfg("padBoth", 6000, 6000)).is_err());
    }

    #[test]
    fn replacement_uses_nearest_original_rgb_first_tie_and_preserves_alpha() {
        let cfg = validate(
            &json!({"operation":"colorReplace","colorReplace":{"tolerance":5,"rules":[
            {"from":"#000000","to":"#0A0000"},{"from":"#0a0000","to":"#ffffff"}]}}),
        )
        .unwrap();
        let mut img = RgbaImage::from_raw(
            5,
            1,
            vec![
                0, 0, 0, 128, 5, 0, 0, 255, 8, 0, 0, 255, 10, 0, 0, 0, 23, 0, 0, 255,
            ],
        )
        .unwrap();
        replace(&mut img, &cfg.replacement);
        assert_eq!(
            img.into_raw(),
            vec![10, 0, 0, 128, 10, 0, 0, 255, 255, 255, 255, 255, 10, 0, 0, 0, 23, 0, 0, 255]
        );
    }

    #[test]
    fn preview_uses_alpha_weight_and_stable_order() {
        let img = RgbaImage::from_raw(
            4,
            1,
            vec![1, 0, 0, 64, 1, 0, 0, 64, 0, 0, 1, 128, 2, 0, 0, 0],
        )
        .unwrap();
        let v = preview(&img);
        assert_eq!(
            v["palette"],
            json!({"colors":[{"color":"#000001","share":0.5},{"color":"#010000","share":0.5}],"sampled":false,"truncated":false})
        );
        assert_eq!(v["preview"]["data"], json!(img.into_raw()));
        let large = RgbaImage::from_fn(512, 512, |x, _| Rgba([x as u8, 0, 0, 255]));
        let v = preview(&large);
        assert_eq!(v["palette"]["sampled"], true);
        assert_eq!(v["palette"]["truncated"], true);
        assert_eq!(v["palette"]["colors"].as_array().unwrap().len(), 24);
        assert_eq!(v["preview"]["width"], 256);
        assert_eq!(v["preview"]["data"][4], 2);
    }
}
