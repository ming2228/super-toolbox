//! Static path trie. Each visited node stores either a scalar's original bytes
//! or container metadata. Array indexes are sparse, even for the last element
//! of a multi-million element array. This representation never leaves the engine.
use crate::{expr::Step, row, Plan};
use std::collections::HashMap;

#[derive(Default)]
struct Node {
    fields: HashMap<String, usize>,
    indices: HashMap<usize, usize>,
    path: String,
    value: Vec<u8>,
    needs_text: bool,
    queried: bool,
}

#[derive(Default)]
pub(crate) struct Projection {
    nodes: Vec<Node>,
    bytes: usize,
}

pub(crate) fn path(steps: &[Step]) -> String {
    let mut key = String::new();
    for step in steps {
        match step {
            Step::Field(s) => {
                key.push('.');
                key.push_str(&serde_json::to_string(s).unwrap());
            }
            Step::Index(i) => {
                key.push('#');
                key.push_str(&i.to_string());
            }
        }
    }
    key
}

impl Projection {
    pub fn new(filter: &Plan, sort: &Plan) -> Self {
        let mut result = Self::default();
        for plan in [filter, sort] {
            if let Plan::Ast(e) = plan {
                e.visit_paths(&mut |steps, needs_text| result.insert(steps, needs_text));
            }
        }
        result
    }

    fn insert(&mut self, steps: &[Step], needs_text: bool) {
        if self.nodes.is_empty() {
            self.nodes.push(Node::default());
        }
        let mut id = 0;
        for (pos, step) in steps.iter().enumerate() {
            let next = self.nodes.len();
            let node = &mut self.nodes[id];
            if matches!(step,Step::Field(key) if key=="length") {
                // JS length may use the parent array or string metadata.
                node.queried = true;
            }
            id = *match step {
                Step::Field(s) => node.fields.entry(s.clone()).or_insert(next),
                Step::Index(i) => node.indices.entry(*i).or_insert(next),
            };
            if id == next {
                self.nodes.push(Node {
                    path: path(&steps[..=pos]),
                    ..Node::default()
                });
            }
        }
        // A value comparison or sort wins over any type or length checks,
        // including when the same field occurs in both scripts.
        self.nodes[id].queried = true;
        self.nodes[id].needs_text |= needs_text;
    }

    pub fn needs_text(&self, id: usize) -> bool {
        self.nodes[id].needs_text
    }
    pub fn text_length(&mut self, id: usize, bytes: usize, chars: usize, units: usize) {
        use std::io::Write;
        if !self.nodes[id].queried {
            return;
        }
        write!(self.nodes[id].value, "[null,{bytes},{chars},{units}]").unwrap();
    }
    pub fn root(&self) -> Option<usize> {
        (!self.nodes.is_empty()).then_some(0)
    }
    pub fn field(&self, parent: usize, key: &str) -> Option<usize> {
        self.nodes[parent].fields.get(key).copied()
    }
    pub fn index(&self, parent: usize, index: usize) -> Option<usize> {
        self.nodes[parent].indices.get(&index).copied()
    }
    pub fn extend(&mut self, id: usize, bytes: &[u8]) -> Result<(), String> {
        if bytes.len() > super::stream::MAX_BYTES - self.bytes {
            return Err("单条成员选取的字段合计超过 8 MiB".into());
        }
        self.nodes[id].value.extend_from_slice(bytes);
        self.bytes += bytes.len();
        Ok(())
    }
    pub fn push(&mut self, id: usize, b: u8) -> Result<(), String> {
        if self.bytes == super::stream::MAX_BYTES {
            return Err("单条成员选取的字段合计超过 8 MiB".into());
        }
        self.nodes[id].value.push(b);
        self.bytes += 1;
        Ok(())
    }
    pub fn container(&mut self, id: usize, array: bool, count: usize, has_null: bool) {
        use std::io::Write;
        if !self.nodes[id].queried {
            return;
        }
        write!(self.nodes[id].value, "[{array},{count},{has_null}]").unwrap();
    }
    // Construct only the queried scalars and compact container metadata. The
    // validated unselected fields never need decoding or an intermediate DOM.
    pub fn scalar_only(&self) -> bool {
        self.nodes.iter().all(|node| {
            !node.queried
                || matches!(
                    node.value.first(),
                    None | Some(b'-' | b'0'..=b'9' | b'n' | b'f' | b't')
                )
        })
    }
    // Only return original JSON scalar tokens, never the arrays used for
    // compact string length / container metadata.
    pub fn original_scalar(&self, id: usize) -> Option<&str> {
        let bytes = &self.nodes.get(id)?.value;
        if bytes.is_empty() || bytes[0] == b'[' {
            return None;
        }
        std::str::from_utf8(bytes).ok()
    }
    pub fn token(&self, steps: &[Step]) -> Option<&str> {
        let mut id = self.root()?;
        for step in steps {
            id = match step {
                Step::Field(key) => self.field(id, key)?,
                Step::Index(i) => self.index(id, *i)?,
            };
        }
        let node = &self.nodes[id];
        if !node.queried || node.value.is_empty() {
            return None;
        }
        std::str::from_utf8(&node.value).ok()
    }
    pub fn row(&self) -> Result<row::Json, String> {
        let mut result = row::Json::Object(Default::default());
        let row::Json::Object(ref mut fields) = result else {
            unreachable!()
        };
        for node in self
            .nodes
            .iter()
            .filter(|n| n.queried && !n.value.is_empty())
        {
            let text = std::str::from_utf8(&node.value).map_err(|e| e.to_string())?;
            fields.insert(
                node.path.clone(),
                row::parse(text).map_err(|e| e.to_string())?,
            );
        }
        Ok(result)
    }
    pub fn reset(&mut self) {
        self.bytes = 0;
        for node in &mut self.nodes {
            // Do not retain a separate large allocation for every path.
            if node.value.capacity() > 4096 {
                node.value = Vec::new();
            } else {
                node.value.clear();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::{stream::MAX_BYTES, Engine};
    use serde_json::json;

    fn run(source: &str, lang: &str, filter: &str, sort: &str) -> Result<Engine, String> {
        let mut job = Engine::new(&json!({"lang":lang,"filter":filter,"sort":sort}).to_string())?;
        for bytes in source.as_bytes().chunks(4093) {
            job.first(bytes)?;
        }
        job.prepare()?;
        for bytes in source.as_bytes().chunks(997) {
            job.feed(bytes)?;
        }
        assert_eq!(job.fallbacks, 0);
        Ok(job)
    }

    #[test]
    fn original_spans_and_exact_numbers_across_large_skipped_values() {
        let member = format!(
            r#"{{"ok":true,"blob":"{}","\u0069d":9007199254740993}}"#,
            "界".repeat(MAX_BYTES / 3 + 1)
        );
        let source = format!(
            r#"[ {}, {{"ok":true,"id":9007199254740992}}, {{"ok":false}} ]"#,
            member
        );
        let mut job = run(
            &source,
            "javascript",
            "return item.ok",
            "const id = item.id; return id",
        )
        .unwrap();
        assert_eq!(job.spans.get(0).unwrap(), [2, 2, 2 + member.len() as u32]);
        assert_eq!(job.finish().unwrap(), [1, 0]);
        let source = format!(r#"{{ "茶\u1234" : {} , "a": {{"ok":true}} }}"#, member);
        let mut job = run(&source, "javascript", "return value.ok", "return key").unwrap();
        let [key, start, end] = job.spans.get(0).unwrap().map(|n| n as usize);
        assert_eq!(&source[key..start], r#""茶\u1234" : "#);
        assert_eq!(&source[start..end], member);
        assert_eq!(job.finish().unwrap(), [1, 0]);
    }

    #[test]
    fn sparse_array_and_length_in_all_languages() {
        let source = format!(r#"[{{"a":[{}{{"ok":true}}]}}]"#, "0,".repeat(65536));
        for (lang, filter) in [
            (
                "javascript",
                "return item.a.length === 65537 && item.a[65536].ok",
            ),
            ("typescript", "return item.a[65536].ok"),
            ("lua", "return item.a[65537].ok"),
            ("php", "return $item->a[65536]->ok;"),
            ("ruby", "return item['a'][65536]['ok']"),
            ("python", "return item['a'][65536]['ok']"),
        ] {
            let mut job = run(&source, lang, filter, "").unwrap();
            assert_eq!(job.finish().unwrap(), [0], "{lang}");
        }
        for filter in ["return item[foo]", "return item.missing"] {
            assert!(run(&source, "javascript", filter, "").is_err());
        }
    }

    #[test]
    fn validates_unselected_content_and_enforces_selected_budget() {
        let mut source = format!(r#"[{{"x":"{}","ok":true}}]"#, "a".repeat(MAX_BYTES));
        assert!(
            run(&source, "javascript", "return item.ok", "return item.x")
                .err()
                .unwrap()
                .contains("8 MiB")
        );
        source.replace_range(MAX_BYTES..MAX_BYTES + 6, r#"\uD800"#);
        assert!(run(&source, "javascript", "return item.ok", "").is_err());
    }
    #[test]
    fn metadata_only_large_strings_preserve_language_units() {
        let n = MAX_BYTES;
        let source = format!(
            r#"[{{"x":"{}界😀\uD834\uDD1E\u00e9\u4e00\u0041\n"}}]"#,
            "x".repeat(n)
        );
        for (lang, filter) in [
            (
                "javascript",
                format!(
                    "return typeof item.x === 'string' && item.x.length === {}",
                    n + 9
                ),
            ),
            (
                "typescript",
                format!("return item.x['length'] === {}", n + 9),
            ),
            ("python", format!("return len(item['x']) == {}", n + 7)),
            ("ruby", format!("return item['x'].size == {}", n + 7)),
            ("lua", format!("return #item.x == {}", n + 18)),
            ("php", format!("return strlen($item->x) === {};", n + 18)),
        ] {
            let mut job = run(&source, lang, &filter, "").unwrap();
            assert_eq!(job.finish().unwrap(), [0], "{lang}");
        }
        for (filter, sort) in [
            ("return typeof item.x === 'string'", "return item.x"),
            ("return item.x.length > 0 && item.x === 'x'", ""),
        ] {
            assert!(run(&source, "javascript", filter, sort)
                .err()
                .unwrap()
                .contains("8 MiB"));
        }
    }
}
