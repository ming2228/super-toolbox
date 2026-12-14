use axum::{
    extract::{FromRequest, Multipart, Request},
    response::{IntoResponse, Response},
};
use rquickjs::{ArrayBuffer, CatchResultExt, Context, Function, Runtime};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    fmt::Write as _,
    io::{Cursor, Write},
    path::{Path, PathBuf},
    time::Instant,
};
use ttf_parser::{Face, OutlineBuilder};
type Res<T> = Result<T, String>;
type Fields = HashMap<String, String>;
fn err(e: impl ToString) -> String {
    e.to_string()
}
fn fonts() -> BTreeMap<String, PathBuf> {
    let mut out = BTreeMap::new();
    let dir = std::env::var_os("NODE_TOOLS_FONTS")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../server/src/assets/fonts")
        });
    if let Ok(list) = std::fs::read_dir(dir) {
        for item in list.flatten() {
            let file = item.path();
            if matches!(
                file.extension().and_then(|v| v.to_str()),
                Some("ttf" | "otf")
            ) && file.is_file()
            {
                out.insert(item.file_name().to_string_lossy().into_owned(), file);
            }
        }
    }
    out
}
#[derive(Default)]
struct Outline {
    d: String,
    x: f32,
}
impl OutlineBuilder for Outline {
    fn move_to(&mut self, x: f32, y: f32) {
        let _ = write!(self.d, "M{} {y}", x + self.x);
    }
    fn line_to(&mut self, x: f32, y: f32) {
        let _ = write!(self.d, "L{} {y}", x + self.x);
    }
    fn quad_to(&mut self, a: f32, b: f32, x: f32, y: f32) {
        let _ = write!(self.d, "Q{} {b} {} {y}", a + self.x, x + self.x);
    }
    fn curve_to(&mut self, a: f32, b: f32, c: f32, d: f32, x: f32, y: f32) {
        let _ = write!(
            self.d,
            "C{} {b} {} {d} {} {y}",
            a + self.x,
            c + self.x,
            x + self.x
        );
    }
    fn close(&mut self) {
        self.d.push('Z')
    }
}
fn text_svg(p: &Fields, data: &[u8], default: bool) -> Res<Value> {
    let get = |k: &str| p.get(k).map(String::as_str).unwrap_or("");
    let number = |k: &str, default: f32| {
        get(k)
            .parse::<f32>()
            .ok()
            .filter(|v| v.is_finite() && *v > 0. && *v <= 65536.)
            .unwrap_or(default)
    };
    let face = Face::parse(data, 0).map_err(|_| "无法解析字体")?;
    let text = get("text").trim();
    if text.is_empty() || text.chars().count() > 1024 {
        return Err("请输入 1 至 1024 个字".into());
    }
    let mut out = Outline::default();
    let mut left = f32::MAX;
    let mut right = f32::MIN;
    let mut top = f32::MIN;
    let mut bottom = f32::MAX;
    for ch in text.chars() {
        let id = face
            .glyph_index(ch)
            .ok_or_else(|| format!("字体缺少字符 {ch}"))?;
        if let Some(rect) = face.outline_glyph(id, &mut out) {
            left = left.min(out.x + rect.x_min as f32);
            right = right.max(out.x + rect.x_max as f32);
            top = top.max(rect.y_max as f32);
            bottom = bottom.min(rect.y_min as f32);
        }
        out.x += face.glyph_hor_advance(id).unwrap_or_default() as f32;
        if out.d.len() > 8 * 1024 * 1024 {
            return Err("轮廓过大".into());
        }
    }
    if left >= right || bottom >= top {
        return Err("未找到文字轮廓".into());
    }
    let ratio = number("fontSize", 72.) / face.units_per_em() as f32;
    let (pw, ph) = ((right - left) * ratio, (top - bottom) * ratio);
    let round = |x: f32| {
        if get("canvasSizeRound") == "exact" {
            x
        } else {
            x.ceil()
        }
    };
    let pad = number("padding", 0.).min(0.45);
    let fit = !matches!(get("fitInCanvas"), "false" | "0");
    let h = round(number("height", ph));
    let w = round(number("width", pw));
    let (mode, w, h, scale, x, y) = match get("canvasMode") {
        "fixed-height" => {
            let max = h * (1. - 2. * pad) / ph;
            let scale = if fit { max } else { max.min(1.) };
            (
                "fixed-height",
                round(pw * scale),
                h,
                scale,
                0.,
                (h - ph * scale) / 2.,
            )
        }
        "fixed" if fit => (
            "fixed",
            w,
            h,
            (w / pw).min(h / ph) * (1. - 2. * pad),
            w * pad,
            h * pad,
        ),
        "fixed" => ("fixed", w, h, 1., 0., 0.),
        _ => ("auto", round(pw), round(ph), 1., 0., 0.),
    };
    let fill = get("fill");
    let fill = if fill.is_empty() { "#333333" } else { fill };
    if !fill
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || "#.,% ()".contains(c))
        || fill.to_ascii_lowercase().contains("url")
    {
        return Err("颜色无效".into());
    }
    let view = format!("0 0 {w} {h}");
    let a = ratio * scale;
    let svg = format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="{view}" width="{w}" height="{h}"><path transform="matrix({a} 0 0 -{a} {} {})" d="{}" fill="{fill}"/></svg>"#,
        x - left * a,
        y + top * a,
        out.d
    );
    let name = face
        .names()
        .into_iter()
        .find(|n| n.name_id == ttf_parser::name_id::FAMILY)
        .and_then(|n| n.to_string())
        .unwrap_or_else(|| "custom-font".into());
    Ok(
        json!({"svg":svg,"width":w,"height":h,"viewBox":view,"pathWidth":pw,"pathHeight":ph,"canvasMode":mode,"scale":scale,"fontName":name,"filename":"text-icon.svg","hasDefaultFont":default}),
    )
}
fn draw(group: &usvg::Group, d: &mut String, scale: f32, height: f32) -> Res<()> {
    use usvg::tiny_skia_path::PathSegment::*;
    for node in group.children() {
        match node {
            usvg::Node::Group(g) => draw(g, d, scale, height)?,
            usvg::Node::Path(p) if p.is_visible() => {
                let transform = p.abs_transform();
                let xy = |mut pt: usvg::tiny_skia_path::Point| {
                    transform.map_point(&mut pt);
                    format!("{:.3} {:.3}", pt.x * scale, height - pt.y * scale)
                };
                for seg in p.data().segments() {
                    match seg {
                        MoveTo(a) => write!(d, "M{}", xy(a)),
                        LineTo(a) => write!(d, "L{}", xy(a)),
                        QuadTo(a, b) => write!(d, "Q{} {}", xy(a), xy(b)),
                        CubicTo(a, b, c) => write!(d, "C{} {} {}", xy(a), xy(b), xy(c)),
                        Close => write!(d, "Z"),
                    }
                    .map_err(err)?;
                    if d.len() > 4 * 1024 * 1024 {
                        return Err("图标过于复杂".into());
                    }
                }
            }
            _ => {}
        }
    }
    Ok(())
}
fn ttf(svg: &str, name: &str, prefix: &str, list: Value) -> Res<(Vec<u8>, String, String)> {
    let rt = Runtime::new().map_err(err)?;
    rt.set_memory_limit(256 * 1024 * 1024);
    let start = Instant::now();
    rt.set_interrupt_handler(Some(Box::new(move || start.elapsed().as_secs() > 30)));
    Context::full(&rt).map_err(err)?.with(|ctx| {
        ctx.eval::<(), _>(include_str!(concat!(env!("OUT_DIR"), "/fonts.js")))
            .catch(&ctx)
            .map_err(err)?;
        let render: Function = ctx.globals().get("templates").map_err(err)?;
        let result: String = render
            .call((name, prefix, list.to_string()))
            .catch(&ctx)
            .map_err(err)?;
        let [css, html]: [String; 2] = serde_json::from_str(&result).map_err(err)?;
        let f: Function = ctx.globals().get("ttf").map_err(err)?;
        let buf: ArrayBuffer = f.call((svg,)).catch(&ctx).map_err(err)?;
        let bytes = buf.as_bytes().ok_or("字体转换失败")?.to_vec();
        Face::parse(&bytes, 0).map_err(|_| "生成的字体无法读取")?;
        Ok((bytes, css, html))
    })
}
// Use untransformed OpenType tables for both WOFF containers.
fn webfonts(ttf: &[u8]) -> Res<(Vec<u8>, Vec<u8>)> {
    let n = u16::from_be_bytes(ttf[4..6].try_into().unwrap()) as usize;
    let mut one = vec![0; 44 + n * 20];
    let mut two = vec![0; 48];
    let mut stream = vec![];
    for i in 0..n {
        let r = 12 + i * 16;
        let t = ttf.get(r..r + 16).ok_or("字体目录错误")?;
        let start = u32::from_be_bytes(t[8..12].try_into().unwrap()) as usize;
        let len = u32::from_be_bytes(t[12..16].try_into().unwrap()) as usize;
        let data = ttf.get(start..start + len).ok_or("字体表越界")?;
        let offset = (one.len() as u32).to_be_bytes();
        let k = 44 + i * 20;
        one[k..k + 4].copy_from_slice(&t[..4]);
        one[k + 4..k + 8].copy_from_slice(&offset);
        one[k + 8..k + 12].copy_from_slice(&t[12..]);
        one[k + 12..k + 16].copy_from_slice(&t[12..]);
        one[k + 16..k + 20].copy_from_slice(&t[4..8]);
        one.extend(data);
        one.resize(one.len().next_multiple_of(4), 0);
        two.push(if matches!(&t[..4], b"glyf" | b"loca") {
            255
        } else {
            63
        });
        two.extend(&t[..4]);
        for shift in (0..5).rev() {
            let v = len >> (shift * 7);
            if v != 0 || shift == 0 {
                two.push((v & 127) as u8 | if shift > 0 { 128 } else { 0 })
            }
        }
        stream.extend_from_slice(data);
    }
    let offset = two.len();
    brotli::BrotliCompress(
        &mut Cursor::new(stream),
        &mut two,
        &brotli::enc::BrotliEncoderParams {
            quality: 5,
            ..Default::default()
        },
    )
    .map_err(err)?;
    let size = (two.len() - offset) as u32;
    two[20..24].copy_from_slice(&size.to_be_bytes());
    for (buf, tag) in [(&mut one, b"wOFF"), (&mut two, b"wOF2")] {
        let len = buf.len() as u32;
        buf[..4].copy_from_slice(tag);
        buf[4..8].copy_from_slice(&ttf[..4]);
        buf[8..12].copy_from_slice(&len.to_be_bytes());
        buf[12..14].copy_from_slice(&ttf[4..6]);
        buf[16..20].copy_from_slice(&(ttf.len() as u32).to_be_bytes());
    }
    Ok((one, two))
}
fn build(p: Fields, mut files: Vec<(String, Vec<u8>)>, preview: bool) -> Res<Response> {
    let name = p.get("fontName").map(String::as_str).unwrap_or("iconfont");
    let prefix = p.get("prefix").map(String::as_str).unwrap_or("icon");
    let valid = |s: &str| {
        !s.is_empty()
            && s.len() < 160
            && s.chars()
                .all(|c| c.is_alphanumeric() || c == '_' || c == '-')
    };
    if !valid(name) || !valid(prefix) || files.is_empty() || files.len() > 2048 {
        return Err("字体名称、前缀或数量无效".into());
    }
    let code = p
        .get("startUnicode")
        .and_then(|v| u32::from_str_radix(v.trim_start_matches("0x"), 16).ok())
        .unwrap_or(0xe600);
    let h = p
        .get("fontHeight")
        .and_then(|v| v.parse::<u16>().ok())
        .unwrap_or(1000)
        .clamp(16, 16384);
    let mut svg = format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg"><defs><font id="{name}" horiz-adv-x="{h}"><font-face font-family="{name}" units-per-em="{h}" ascent="{h}" descent="0"/><missing-glyph horiz-adv-x="0"/>"#
    );
    let mut entries = vec![];
    let mut codes = json!({});
    let opts = usvg::Options {
        image_href_resolver: usvg::ImageHrefResolver {
            resolve_data: Box::new(|_, _, _| None),
            resolve_string: Box::new(|_, _| None),
        },
        ..Default::default()
    };
    files.sort_by(|a, b| a.0.cmp(&b.0));
    for (i, (filename, data)) in files.into_iter().enumerate() {
        let path = Path::new(&filename);
        let stem = path.file_stem().and_then(|v| v.to_str()).unwrap_or("");
        if !filename.to_ascii_lowercase().ends_with(".svg")
            || !valid(stem)
            || codes.get(stem).is_some()
        {
            return Err("图标名称无效或重复".into());
        }
        let tree =
            usvg::Tree::from_str(std::str::from_utf8(&data).map_err(err)?, &opts).map_err(err)?;
        let scale = if p.get("normalize").is_some_and(|v| v == "false") {
            1.
        } else {
            h as f32 / tree.size().height()
        };
        let mut d = String::new();
        draw(tree.root(), &mut d, scale, h as f32)?;
        if d.is_empty() {
            return Err(format!("{stem} 缺少矢量路径"));
        }
        let u = code
            .checked_add(i as u32)
            .filter(|v| char::from_u32(*v).is_some())
            .ok_or("Unicode 超出范围")?;
        write!(
            svg,
            r#"<glyph glyph-name="{stem}" unicode="&#x{u:x};" horiz-adv-x="{}" d="{d}"/>"#,
            (tree.size().width() * scale).round()
        )
        .map_err(err)?;
        if svg.len() > 16 * 1024 * 1024 {
            return Err("图标总大小超限".into());
        }
        entries.push(json!({"name":stem,"code":u}));
        codes[stem] = json!(format!("{u:04x}"));
    }
    svg += "</font></defs></svg>";
    let (ttf, css, html) = ttf(&svg, name, prefix, json!(entries))?;
    let meta = json!({"fontName":name,"prefix":prefix,"codepoints":codes,"warnings":[]});
    let extensions = ["svg", "ttf", "woff", "woff2", "css", "html", "json"];
    if preview {
        return Ok(crate::ok(json!({"fontName":name,"css":css,"codepoints":codes,"fileList":extensions.map(|ext|format!("{name}.{ext}")),"warnings":[]})).into_response());
    }
    let (woff, woff2) = webfonts(&ttf)?;
    let mut zip = zip::ZipWriter::new(Cursor::new(vec![]));
    for (ext, data) in extensions.into_iter().zip([
        svg.into_bytes(),
        ttf,
        woff,
        woff2,
        css.into_bytes(),
        html.into_bytes(),
        meta.to_string().into_bytes(),
    ]) {
        zip.start_file(
            format!("{name}.{ext}"),
            zip::write::SimpleFileOptions::default(),
        )
        .map_err(err)?;
        zip.write_all(&data).map_err(err)?;
    }
    Ok((
        [
            ("content-type", "application/zip".to_string()),
            (
                "content-disposition",
                format!(
                    "attachment; filename*=UTF-8''{}.zip",
                    percent_encoding::utf8_percent_encode(name, percent_encoding::NON_ALPHANUMERIC)
                ),
            ),
        ],
        zip.finish().map_err(err)?.into_inner(),
    )
        .into_response())
}
pub(super) async fn handle(action: &str, mut fields: Fields, req: Request) -> Res<Response> {
    let fonts = fonts();
    let default = fonts.keys().next();
    if req.method() == "GET" && matches!(action, "fonts" | "text-to-svg/status") {
        let list: Vec<_> = fonts
            .keys()
            .map(|v| json!({"name":v,"id":v,"filename":v}))
            .collect();
        return Ok(crate::ok(json!({"fonts":list,"defaultFontId":default,"hasDefaultFont":default.is_some(),"defaultFontPath":default,"fontsDir":"server/src/assets/fonts","assetsUrlPrefix":"/assets"})).into_response());
    }
    if req.method() != "POST" || !matches!(action, "preview" | "build" | "text-to-svg") {
        return Err("请求无效".into());
    }
    let mut form = Multipart::from_request(req, &()).await.map_err(err)?;
    let mut files = vec![];
    while let Some(part) = form.next_field().await.map_err(err)? {
        if let Some(name) = part.file_name() {
            files.push((name.to_owned(), part.bytes().await.map_err(err)?.to_vec()))
        } else {
            fields.insert(
                part.name().unwrap_or("").into(),
                part.text().await.map_err(err)?,
            );
        }
    }
    if action == "text-to-svg" {
        let data = match files.pop() {
            Some((_, data)) => data,
            None => {
                let key = fields
                    .get("bundledFont")
                    .filter(|s| !s.is_empty())
                    .or(default)
                    .ok_or("请上传字体")?;
                std::fs::read(fonts.get(key).ok_or("字体不存在")?).map_err(err)?
            }
        };
        return Ok(crate::ok(text_svg(&fields, &data, default.is_some())?).into_response());
    }
    let preview = action == "preview";
    tokio::task::spawn_blocking(move || build(fields, files, preview))
        .await
        .map_err(err)?
}
