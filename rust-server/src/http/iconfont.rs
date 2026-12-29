use serde_json::{json, Value};
use std::{collections::HashMap, fmt::Write as _, path::Path};
type Res<T> = Result<T, String>;
fn err(e: impl ToString) -> String {
    e.to_string()
}

pub(super) const EXTENSIONS: [&str; 7] = ["svg", "ttf", "woff", "woff2", "css", "html", "json"];

// Only native ZIP exports consume the paths and template inputs.
#[cfg_attr(target_arch = "wasm32", allow(dead_code))]
pub(super) struct Font {
    pub name: String,
    pub prefix: String,
    pub codes: Value,
    pub css: String,
    pub svg: String,
    pub entries: Vec<Value>,
}

impl Font {
    pub fn preview(self) -> Value {
        let name = self.name;
        json!({"fontName":name,"css":self.css,"codepoints":self.codes,"fileList":EXTENSIONS.map(|ext|format!("{name}.{ext}")),"warnings":[]})
    }
}

fn stylesheet(name: &str) -> String {
    format!(
        r#"@font-face {{
  font-family: "{name}";
  src: url("{name}.woff2") format("woff2"),
       url("{name}.woff") format("woff"),
       url("{name}.ttf") format("truetype");
  font-display: swap;
}}

.{name} {{
  font-family: "{name}" !important;
  font-style: normal;
  font-weight: normal;
  line-height: 1;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
}}

"#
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
pub(super) fn prepare(
    p: HashMap<String, String>,
    mut files: Vec<(String, Vec<u8>)>,
    preview: bool,
) -> Res<Font> {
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
    let mut css = stylesheet(name);
    let mut total = 0;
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
        if total + svg.len() > 16 * 1024 * 1024 {
            return Err("图标总大小超限".into());
        }
        if preview {
            // Validate the very same paths and total limit without retaining all the glyphs.
            total += svg.len();
            svg.clear();
        } else {
            entries.push(json!({"name":stem,"code":u}));
        }
        writeln!(
            css,
            r#".{prefix}-{stem}::before {{ content: "\{u:04x}"; }}"#
        )
        .map_err(err)?;
        codes[stem] = json!(format!("{u:04x}"));
    }
    svg += "</font></defs></svg>";
    Ok(Font {
        name: name.to_owned(),
        prefix: prefix.to_owned(),
        svg,
        css,
        entries,
        codes,
    })
}
