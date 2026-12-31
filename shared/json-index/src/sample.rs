//! Probe only rows actually attempted by the language preview. The stage
//! receives original tokens (including large numbers), keys and indexes.
//! No script is interpreted here, and no transformed data is retained.
use super::{row, Plan, Row, TransformPlan, Value};
use serde_json::{json, value::RawValue, Value as Json};
use std::cell::{Cell, RefCell};

#[derive(Clone, Copy, Default)]
struct Trace {
    step: Option<usize>,
    handled: Option<usize>,
    caught_reason: Option<&'static str>,
    failure: Option<&'static str>,
}

thread_local! {
    static TRACE: Cell<Option<Trace>> = const { Cell::new(None) };
    static LINES: RefCell<Option<Vec<usize>>> = const { RefCell::new(None) };
}

pub(super) fn source_lines(lines: Vec<usize>) {
    LINES.with(|cell| {
        if cell.borrow().is_some() {
            cell.replace(Some(lines));
        }
    });
}
#[inline(always)]
fn update(f: impl FnOnce(&mut Trace)) {
    TRACE.with(|state| {
        if let Some(mut trace) = state.get() {
            f(&mut trace);
            state.set(Some(trace));
        }
    });
}
#[inline(always)]
pub(super) fn step(index: usize) {
    update(|t| t.step = Some(index));
}
pub(super) fn caught(reason: &'static str) {
    update(|t| {
        if t.handled.is_none() {
            t.handled = Some(t.step.unwrap_or(0));
            t.caught_reason = Some(reason);
        }
        t.failure = None;
    });
}
pub(super) fn handled() {
    update(|t| {
        t.handled.get_or_insert(t.step.unwrap_or(0));
    });
}
pub(super) fn fail(reason: &'static str) {
    update(|t| {
        t.failure.get_or_insert(reason);
    });
}

enum Execution {
    Selection(Plan),
    Transform(Option<TransformPlan>),
}

struct Stage {
    execution: Execution,
    lines: Vec<usize>,
    single: Option<usize>,
    decoder: Option<usize>,
}

fn unique(mut lines: impl Iterator<Item = usize>) -> Option<usize> {
    let n = lines.next()?;
    lines.next().is_none().then_some(n)
}

impl Stage {
    fn compile(source: &str, compile: impl FnOnce() -> Execution) -> Self {
        LINES.with(|cell| cell.replace(Some(vec![])));
        let execution = compile();
        let lines = LINES.with(|cell| cell.take().unwrap_or_default());
        // Oversized programs are rejected by the planner. Never allocate a
        // second copy just to find a decoder in an unsupported script.
        let source = if source.len() <= 4096 { source } else { "" };
        let numbered = || {
            source
                .lines()
                .enumerate()
                .map(|(n, line)| (n + 1, line.trim()))
        };
        let single = unique(numbered().filter_map(|(i, s)| (!s.is_empty()).then_some(i)));
        let decoder = unique(numbered().filter_map(|(i, s)| {
            let compact = s.split_ascii_whitespace().collect::<String>();
            [
                "JSON.parse(",
                "json.loads(",
                "json_decode_exact(",
                "tryParseJson(",
            ]
            .iter()
            .any(|name| compact.contains(name))
            .then_some(i)
        }));
        Self {
            execution,
            lines,
            single,
            decoder,
        }
    }

    fn inspect(
        &self,
        raw: &str,
        key: Option<&str>,
        index: usize,
        length: usize,
        stage: usize,
        out: &mut Vec<u8>,
    ) -> Json {
        if matches!(
            self.execution,
            Execution::Selection(Plan::Original) | Execution::Transform(None)
        ) {
            return json!({"kind":"unsupported","reason":"该脚本未生成 AST 计划"});
        }
        TRACE.with(|t| t.set(Some(Trace::default())));
        let mut error = None;
        let ok = match &self.execution {
            Execution::Transform(Some(plan)) => {
                out.clear();
                if let Some(key) = key {
                    let member = format!("{}:{}", json!(key), raw);
                    plan.apply(member.as_bytes(), index, length, out)
                } else {
                    plan.apply(raw.as_bytes(), index, length, out)
                }
            }
            Execution::Selection(plan) => {
                // Mirror Engine::item without its optional streaming projection:
                // only the expression AST needs a decoded row. The IR reads raw tokens.
                let item = if matches!(plan, Plan::Ast(_)) {
                    row::parse(raw).ok()
                } else {
                    Some(row::Json::Null)
                };
                item.is_some_and(|item| {
                    let row = Row {
                        item: &item,
                        projected: false,
                        scalar: None,
                        key,
                        index,
                        length,
                    };
                    let mut buffer = String::new();
                    let result = plan.eval(&row, raw, &mut buffer);
                    if result == Value::Invalid {
                        return false;
                    }
                    if stage == 0 && !matches!(result, Value::Bool(_)) {
                        error = Some("过滤脚本没有返回布尔值");
                        return false;
                    }
                    let mut budget = 64 << 20;
                    if stage == 1 && super::key(result, &mut budget).is_err() {
                        error = Some("排序键超出限制");
                        return false;
                    }
                    true
                })
            }
            Execution::Transform(None) => unreachable!(),
        };
        let trace = TRACE.with(|t| t.take().unwrap());
        let (kind, reason, step) = if let Some(reason) = error {
            ("error", reason, trace.step)
        } else if !ok {
            (
                "replay",
                trace
                    .failure
                    .unwrap_or("当前记录的字段、类型或值超出 AST 支持范围"),
                trace.step,
            )
        } else if let Some(step) = trace.handled {
            (
                "handled",
                trace
                    .caught_reason
                    .unwrap_or("JSON 解析未成功，已由 AST 执行脚本的异常处理分支"),
                Some(step),
            )
        } else {
            return Json::Null;
        };
        let mut result = json!({"kind":kind,"reason":reason});
        let line = step
            .and_then(|n| self.lines.get(n))
            .copied()
            .filter(|&n| n != 0)
            .or(self.single)
            .or_else(|| {
                if kind == "handled" || reason.starts_with("JSON 解析") {
                    self.decoder
                } else {
                    None
                }
            });
        if let Some(line) = line {
            result["line"] = line.into();
        }
        result
    }
}

pub(super) struct Probe {
    stages: [Stage; 3],
    object: bool,
    length: usize,
}

impl Probe {
    pub(super) fn new(input: &[u8], object: bool, length: usize) -> Result<Self, String> {
        let spec: Json = serde_json::from_slice(input).map_err(|e| e.to_string())?;
        let lang = spec["lang"].as_str().ok_or("missing language")?;
        let zone = spec["timeZone"].as_str().unwrap_or_default();
        let stages = ["filter", "sort", "transform"].map(|name| {
            let code = spec[name].as_str().unwrap_or_default();
            Stage::compile(code, || {
                if name == "transform" {
                    Execution::Transform(TransformPlan::compile_with_zone(lang, code, object, zone))
                } else {
                    Execution::Selection(Plan::new(lang, code, zone))
                }
            })
        });
        Ok(Self {
            stages,
            object,
            length,
        })
    }
    pub(super) fn batch(&self, stage: usize, input: &[u8]) -> Result<String, String> {
        let plan = self.stages.get(stage).ok_or("invalid stage")?;
        let rows: Vec<(usize, Option<String>, &RawValue)> =
            serde_json::from_slice(input).map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        let mut results = Vec::with_capacity(rows.len());
        for (index, key, raw) in rows {
            if self.object != key.is_some() {
                return Err("invalid sample key".into());
            }
            results.push(plan.inspect(
                raw.get(),
                key.as_deref(),
                index,
                self.length,
                stage,
                &mut out,
            ));
        }
        serde_json::to_string(&results).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn probe(spec: Json, stage: usize, rows: &str) -> Json {
        let p = Probe::new(spec.to_string().as_bytes(), false, 500000).unwrap();
        serde_json::from_str(&p.batch(stage, rows.as_bytes()).unwrap()).unwrap()
    }
    #[test]
    fn pinpoint_handled_exceptions() {
        let code = r#"item.propertiesCopy = null;
try {
  item.propertiesCopy = JSON.parse(item.properties);
  item.propertiesCopyString = JSON.stringify(item.propertiesCopy);
  item.custom_printer_text = typeof item.custom_printer_text === "object" ? JSON.stringify(item.custom_printer_text) : null;
  item.unit_id = JSON.parse(item.unit_id)
} catch (error) {}
const d_100 = decimal(100);
item.price = decimal(item.price).div(d_100);
return item;"#;
        for lang in ["javascript", "typescript"] {
            let a = probe(
                json!({"lang":lang,"transform":code}),
                2,
                r#"[[20,null,{"properties":"[1]","unit_id":"bad","price":125}],[30,null,{"properties":"1.","unit_id":"bad","price":125}],[40,null,{"properties":"{}","unit_id":"12","price":125}]]"#,
            );
            assert_eq!(a[0]["line"], 6, "{a}");
            assert_eq!(a[0]["kind"], "handled");
            assert!(a[0]["reason"].as_str().unwrap().contains("JSON 解析失败"));
            assert_eq!(a[1]["line"], 3);
            assert_eq!(a[2], Json::Null);
        }
    }
    #[test]
    fn six_guarded_languages() {
        for (lang, code) in [
            ("javascript","try {\nitem.a=JSON.parse(item.a)\n} catch(e) {}\nreturn item"),
            ("typescript","try {\nitem.a=JSON.parse(item.b)\n} catch(e) {}\nreturn item"),
            ("python","try:\n    item['a'] = json.loads(item['b'], parse_float=_decimal)\nexcept Exception:\n    item['a'] = None\nreturn item"),
            ("ruby","begin\n  item['a'] = JSON.parse(item['b'], decimal_class: ToolboxDecimal)\nrescue StandardError\n  item['a'] = nil\nend\nreturn item"),
            ("php","try {\n $item->a = json_decode_exact($item->b);\n } catch (Throwable $e) { unset($item->a); } return $item;"),
            ("lua","\nlocal ok, parsed = tryParseJson(item.b)\nif ok then item.a = parsed end\nreturn item"),
        ] {
            let a = probe(json!({"lang":lang,"transform":code}),2,r#"[[2,null,{"a":"bad","b":"bad"}],[3,null,{"a":"1","b":"1"}]]"#);
            assert_eq!(a[0]["kind"],"handled","{lang}: {a}");
            assert_eq!(a[0]["line"],2,"{lang}: {a}");
            assert_eq!(a[1],Json::Null);
        }
    }
    #[test]
    fn guarded_roundtrip_and_unguarded_decode_differ() {
        let rows = r#"[[3,null,{"x":"bad"}]]"#;
        let bare = "item.copy=JSON.stringify(JSON.parse(item.x))";
        for (code, expected) in [
            (
                format!("try {{\n{bare}\n}}catch(e){{}}\nreturn item"),
                "handled",
            ),
            (format!("\n{bare};\nreturn item"), "replay"),
        ] {
            let a = probe(json!({"lang":"javascript","transform":code}), 2, rows);
            assert_eq!(a[0]["kind"], expected, "{a}");
            assert_eq!(a[0]["line"], 2, "{a}");
        }
    }

    #[test]
    fn actual_stage_results_and_boundaries() {
        for lang in ["javascript", "typescript", "python", "ruby", "lua", "php"] {
            let field = match lang {
                "ruby" | "python" => "item[\"price\"]",
                "php" => "$item->price",
                _ => "item.price",
            };
            let end = if lang == "php" { ";" } else { "" };
            let spec = json!({"lang":lang,
                "filter":format!("return {field} > 0{end}"),
                "sort":format!("return {field} + 1{end}"),
                "transform":format!("return {field} * 2{end}")});
            for stage in 0..=2 {
                let rows = r#"[[0,null,{"price":2}],[9,null,{"price":0}]]"#;
                assert_eq!(
                    probe(spec.clone(), stage, rows),
                    json!([null, null]),
                    "{lang} {stage}"
                );
            }
        }
        let spec = json!({"lang":"javascript","sort":"return item.x","filter":"return 3","transform":"return fetch('x')"});
        let rows =
            json!([[0,null,{"x":"a".repeat(4096)}],[1,null,{"x":"a".repeat(4097)}]]).to_string();
        let a = probe(spec.clone(), 1, &rows);
        assert_eq!(a[0], Json::Null);
        assert_eq!(a[1]["kind"], "error");
        assert_eq!(probe(spec.clone(), 0, &rows)[0]["kind"], "error");
        assert_eq!(probe(spec, 2, &rows)[0]["kind"], "unsupported");
    }
    #[test]
    fn original_context_and_independent_stages() {
        let a = probe(
            json!({"lang":"javascript","filter":"return index === length - 1 || item.x > 0"}),
            0,
            "[[499999,null,{}],[20,null,{}]]",
        );
        assert_eq!(a[0], Json::Null);
        assert_eq!(a[1]["kind"], "replay", "{a}");
        let p=Probe::new(br#"{"lang":"javascript","sort":"return key","transform":"return key === 'ok' ? value : value.missing.n"}"#,true,2).unwrap();
        let rows = br#"[[1,"ok",{}],[0,"bad",{}]]"#;
        assert_eq!(p.batch(1, rows).unwrap(), "[null,null]");
        let b: Json = serde_json::from_str(&p.batch(2, rows).unwrap()).unwrap();
        assert_eq!(b[0], Json::Null);
        assert_eq!(b[1]["kind"], "replay", "{b}");
    }
}
