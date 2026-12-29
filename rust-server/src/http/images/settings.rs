// Mirror shared/imageBatch.ts. Validate drafts before selecting the active operation.
use super::{color, Res, Rgba, Value};

pub(super) use super::codec::{EDGE, PIXELS};
pub(super) const RULE_LIMIT: usize = 24;

#[derive(Clone, Debug)]
pub(super) struct Settings {
    pub crop: Crop,
    pub resize: Resize,
    pub replacement: Replacement,
    pub background: Rgba<u8>,
    pub format: &'static str,
    pub quality: u8,
    pub matte: Rgba<u8>,
}

#[derive(Clone, Debug)]
pub(super) struct Crop {
    pub mode: &'static str,
    pub percent: bool,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub color: [u8; 4],
    pub tolerance: u8,
    pub top: bool,
    pub bottom: bool,
    pub left: bool,
    pub right: bool,
}

#[derive(Clone, Debug)]
pub(super) struct Resize {
    pub mode: &'static str,
    pub width: u32,
    pub height: u32,
    pub align_x: &'static str,
    pub align_y: &'static str,
    pub x: u32,
    pub y: u32,
}

#[derive(Clone, Debug, Default)]
pub(super) struct Replacement {
    pub tolerance: u8,
    pub rules: Vec<([u8; 3], [u8; 3])>,
}

fn object(v: Option<&Value>) -> Res<&Value> {
    match v {
        None => Ok(&Value::Null),
        Some(v) if v.is_object() => Ok(v),
        _ => Err("参数必须是对象".into()),
    }
}

// First option is the default. Explicit null is invalid even for optional fields.
fn choice(v: Option<&Value>, choices: &[&'static str], label: &str) -> Res<&'static str> {
    let Some(v) = v else { return Ok(choices[0]) };
    choices
        .iter()
        .copied()
        .find(|&s| v == s)
        .ok_or_else(|| format!("{label}无效"))
}

fn number(
    v: Option<&Value>,
    default: f64,
    min: f64,
    max: f64,
    integer: bool,
    label: &str,
) -> Res<f64> {
    let Some(v) = v else { return Ok(default) };
    v.as_f64()
        .filter(|&n| n >= min && n <= max && (!integer || n.fract() == 0.0))
        .ok_or_else(|| format!("{label}超出有效范围"))
}

fn hex(v: &Value) -> Option<Rgba<u8>> {
    let digits = v.as_str()?.strip_prefix('#')?;
    (digits.len() == 6 && digits.bytes().all(|b| b.is_ascii_hexdigit())).then(|| color(v))
}

fn background(v: &Value) -> Res<Rgba<u8>> {
    hex(v).ok_or_else(|| "背景色必须是六位十六进制颜色".into())
}

fn crop(v: &Value) -> Res<Crop> {
    let rgba = object(v.get("color"))?;
    let sides = object(v.get("sides"))?;
    let percent = choice(v.get("unit"), &["pixels", "percent"], "裁切坐标单位")? == "percent";
    let side = |key: &str| match sides.get(key) {
        None => Ok(true),
        Some(v) => v.as_bool().ok_or("裁切方向无效"),
    };
    let (top, bottom, left, right) = (side("top")?, side("bottom")?, side("left")?, side("right")?);
    let mut color = [255; 4];
    for (channel, key) in color.iter_mut().zip(["r", "g", "b", "a"]) {
        *channel = number(rgba.get(key), 255., 0., 255., true, "颜色通道")? as u8;
    }
    let coord = |key: &str, default: f64, label: &str| {
        let extent = default > 0.;
        let min = if !extent {
            0.
        } else if percent {
            0.001
        } else {
            1.
        };
        let max = if percent { 100. } else { EDGE as f64 };
        number(
            v.get(key),
            if percent && extent { 100. } else { default },
            min,
            max,
            !percent,
            label,
        )
    };
    Ok(Crop {
        mode: choice(
            v.get("mode"),
            &["none", "free", "transparent", "color"],
            "裁切模式",
        )?,
        percent,
        x: coord("x", 0., "裁切X")?,
        y: coord("y", 0., "裁切Y")?,
        width: coord("width", 800., "裁切宽度")?,
        height: coord("height", 600., "裁切高度")?,
        color,
        tolerance: (number(v.get("tolerance"), 10., 0., 100., false, "颜色容差")? / 100. * 255.)
            as u8,
        top,
        bottom,
        left,
        right,
    })
}

fn replacement(input: Option<&Value>) -> Res<Replacement> {
    let v = object(input).map_err(|_| "颜色替换参数必须是对象")?;
    let tolerance = number(v.get("tolerance"), 0., 0., 100., false, "替换颜色容差")
        .map_err(|_| "替换颜色容差必须为 0～100")?;
    let rules = match v.get("rules") {
        None => &[][..],
        Some(Value::Array(rules)) if rules.len() <= RULE_LIMIT => rules.as_slice(),
        _ => return Err("颜色替换最多支持 24 组规则".into()),
    };
    let mut parsed = Replacement {
        tolerance: (tolerance / 100. * 255.) as u8,
        rules: Vec::with_capacity(rules.len()),
    };
    let rgb = |v: &Value| {
        hex(v)
            .map(|Rgba([r, g, b, _])| [r, g, b])
            .ok_or("原色和目标色必须为六位 HEX 颜色")
    };
    for rule in rules {
        let from = rgb(&rule["from"])?;
        let to = rgb(&rule["to"])?;
        if parsed.rules.iter().any(|(c, _)| *c == from) {
            return Err("同一种原色只能设置一条替换规则".into());
        }
        parsed.rules.push((from, to));
    }
    Ok(parsed)
}

pub(super) fn validate(v: &Value) -> Res<Settings> {
    let v = object(Some(v))?;
    let r = object(v.get("resize"))?;
    let axis = object(r.get("axisCrop"))?;
    if axis["mode"] == "free" {
        return Err("单轴向裁切不支持自由裁切，请选择透明边缘或颜色边缘".into());
    }
    let operation = choice(
        v.get("operation"),
        &["crop", "resize", "colorReplace"],
        "处理功能",
    )?;
    let mut selected = crop(object(v.get("crop"))?)?;
    let replacement = if operation == "colorReplace" {
        replacement(v.get("colorReplace"))?
    } else {
        Replacement::default()
    };
    let alignment = ["center", "start", "end", "offset"];
    let dimension = |key: &str, default: f64, label: &str| {
        number(
            r.get(key),
            default,
            if default == 0. { 0. } else { 1. },
            EDGE as f64,
            true,
            label,
        )
        .map(|n| n as u32)
    };
    let mut resize = Resize {
        mode: choice(
            r.get("mode"),
            &[
                "none",
                "width",
                "height",
                "padWidth",
                "padHeight",
                "padBoth",
            ],
            "尺寸模式",
        )?,
        width: dimension("width", 800., "目标宽度")?,
        height: dimension("height", 600., "目标高度")?,
        align_x: choice(r.get("alignX"), &alignment, "水平位置")?,
        align_y: choice(r.get("alignY"), &alignment, "垂直位置")?,
        x: dimension("x", 0., "固定X")?,
        y: dimension("y", 0., "固定Y")?,
    };
    let mut axis = crop(axis)?;
    let background = if v["background"].is_null() {
        Rgba([0; 4])
    } else {
        background(&v["background"])?
    };
    let format = choice(
        v.get("format"),
        &["original", "png", "jpeg", "webp"],
        "输出格式",
    )?;
    let quality = number(v.get("quality"), 95., 1., 100., true, "质量")? as u8;
    let matte = v
        .get("jpegMatte")
        .map(self::background)
        .transpose()?
        .unwrap_or(Rgba([255; 4]));
    if operation != "resize" {
        resize.mode = "none";
    }
    if operation != "crop" {
        match resize.mode {
            "padWidth" => {
                axis.left = false;
                axis.right = false;
            }
            "padHeight" => {
                axis.top = false;
                axis.bottom = false;
            }
            _ => axis.mode = "none",
        }
        selected = axis;
    }
    if operation == "colorReplace" && replacement.rules.is_empty() {
        return Err("请先添加颜色替换规则".into());
    }
    Ok(Settings {
        crop: selected,
        resize,
        replacement,
        background,
        format,
        quality,
        matte,
    })
}
