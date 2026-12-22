// Read values through field/array access only. No toString, getters or other
// application code runs while all threads are suspended.
use super::*;

const PAGE: usize = 50;
struct Field {
    label: String,
    sig: String,
    id: u64,
}
#[derive(Clone, Copy)]
struct Raw {
    tag: u8,
    bits: u64,
}
impl Raw {
    fn read(r: &mut Reply, width: usize, component: Option<u8>) -> Result<Self> {
        let tag = match component {
            Some(t) if !matches!(t, b'[' | b'L') => t,
            _ => r.byte()?,
        };
        let size = match tag {
            b'Z' | b'B' => 1,
            b'C' | b'S' => 2,
            b'I' | b'F' => 4,
            b'J' | b'D' => 8,
            b'L' | b'[' | b's' | b't' | b'g' | b'l' | b'c' => width,
            _ => return Err(format!("未知 JDWP 类型 {tag}")),
        };
        Ok(Self {
            tag,
            bits: r.id(size)?,
        })
    }
    fn primitive(self) -> Option<String> {
        let n = self.bits;
        Some(match self.tag {
            b'Z' => (n != 0).to_string(),
            b'B' => (n as i8).to_string(),
            b'C' => char::from_u32(n as u32)
                .unwrap_or(char::REPLACEMENT_CHARACTER)
                .to_string(),
            b'S' => (n as i16).to_string(),
            b'I' => (n as i32).to_string(),
            b'J' => (n as i64).to_string(),
            b'F' => f32::from_bits(n as u32).to_string(),
            b'D' => f64::from_bits(n).to_string(),
            _ => return None,
        })
    }
}
impl Vm {
    fn object_type(&mut self, id: u64) -> Result<(u64, String)> {
        let mut r = self.w.call(9, 1, &arg(id, self.w.object))?;
        r.byte()?;
        let class = r.id(self.w.class)?;
        Ok((class, self.signature(class)?))
    }
    fn fields(&mut self, mut class: u64) -> Result<Vec<Field>> {
        let mut fields = vec![];
        while class != 0 {
            let b = arg(class, self.w.class);
            let mut r = self.w.call(2, 4, &b)?;
            for _ in 0..r.count()? {
                let id = r.id(self.w.field)?;
                let label = r.string()?;
                let sig = r.string()?;
                if r.int()? & 8 == 0 {
                    fields.push(Field { label, sig, id })
                }
            }
            class = self.w.call(3, 1, &b)?.id(self.w.class)?;
        }
        Ok(fields)
    }
    fn read_fields(&mut self, id: u64, fields: &[Field]) -> Result<Vec<Raw>> {
        if fields.is_empty() {
            return Ok(vec![]);
        }
        let mut b = arg(id, self.w.object);
        b.int(fields.len() as i32);
        for f in fields {
            b.id(f.id, self.w.field)
        }
        let mut r = self.w.call(9, 2, &b)?;
        (0..r.count()?)
            .map(|_| Raw::read(&mut r, self.w.object, None))
            .collect()
    }
    fn array_length(&mut self, id: u64) -> Result<usize> {
        Ok(self.w.call(13, 1, &arg(id, self.w.object))?.int()? as usize)
    }
    fn render(&mut self, label: &str, sig: &str, raw: Raw) -> Result<Value> {
        let mut ty = name(sig);
        let mut object = None;
        let id = raw.bits;
        let value = if let Some(value) = raw.primitive() {
            value
        } else if id == 0 {
            "null".into()
        } else if raw.tag == b's' {
            ty = "java.lang.String".into();
            self.w.call(10, 1, &arg(id, self.w.object))?.string()?
        } else {
            let (class, sig) = self.object_type(id)?;
            ty = name(&sig);
            object = Some(id.to_string());
            let mut value = format!("{ty}@{id:x}");
            if sig.starts_with('[') {
                value = format!("{}[{}]", name(&sig[1..]), self.array_length(id)?);
            } else {
                let field = match ty.as_str() {
                    "java.lang.Integer"
                    | "java.lang.Long"
                    | "java.lang.Short"
                    | "java.lang.Float"
                    | "java.lang.Double"
                    | "java.lang.Boolean"
                    | "java.lang.Byte"
                    | "java.lang.Character" => Some("value"),
                    "java.util.ArrayList"
                    | "java.util.LinkedList"
                    | "java.util.HashMap"
                    | "java.util.LinkedHashMap"
                    | "java.util.TreeMap" => Some("size"),
                    _ => None,
                };
                if let Some(key) = field {
                    if let Some(f) = self.fields(class)?.into_iter().find(|f| f.label == key) {
                        if let Some(v) = self
                            .read_fields(id, &[f])?
                            .first()
                            .and_then(|v| v.primitive())
                        {
                            if key == "size" {
                                value = format!("{ty} (size={v})")
                            } else {
                                value = v;
                                object = None
                            }
                        }
                    }
                }
            }
            value
        };
        let mut v = json!({"name":label,"type":ty,"value":value});
        if id == 0 && raw.primitive().is_none() {
            v["null"] = json!(true)
        }
        if let Some(id) = object {
            v["objectId"] = json!(id)
        }
        Ok(v)
    }
    pub(in super::super) fn variables(&mut self, thread: &str, frame: &str) -> Result<Value> {
        let id = parse_id(frame)?;
        let (_, loc) = self
            .raw_frames(thread)?
            .into_iter()
            .find(|(n, _)| *n == id)
            .ok_or("栈帧已失效")?;
        if loc.index == u64::MAX || loc.method == 0 {
            return Ok(json!([]));
        }
        let mut b = arg(parse_id(thread)?, self.w.object);
        b.id(id, self.w.frame);
        let mut vars = vec![];
        let mut r = match self.w.call(6, 2, &self.method_arg(loc.class, loc.method)) {
            Err(e) if e == "JDWP 错误 101" => {
                self.warnings
                    .push("缺少局部变量表，请使用 javac -g 编译".into());
                let mut r = self.w.call(16, 3, &b)?;
                let this = Raw::read(&mut r, self.w.object, None)?;
                if this.bits != 0 {
                    vars.push(self.render("this", "Ljava/lang/Object;", this)?)
                }
                return Ok(Value::Array(vars));
            }
            v => v?,
        };
        r.int()?;
        let mut active = vec![];
        for _ in 0..r.count()? {
            let start = r.id(8)?;
            let label = r.string()?;
            let sig = r.string()?;
            let length = r.int()? as u64;
            let slot = r.int()?;
            if loc.index >= start && loc.index - start < length {
                active.push((label, sig, slot))
            }
        }
        if active.is_empty() {
            return Ok(json!([]));
        }
        b.int(active.len() as i32);
        for (_, sig, slot) in &active {
            b.int(*slot);
            b.push(*sig.as_bytes().first().ok_or("无效的局部变量类型")?)
        }
        let mut values = self.w.call(16, 1, &b)?;
        if values.count()? != active.len() {
            return Err("局部变量数量不匹配".into());
        }
        for (label, sig, _) in active {
            let v = Raw::read(&mut values, self.w.object, None)?;
            vars.push(self.render(&label, &sig, v)?)
        }
        Ok(Value::Array(vars))
    }
    fn array_page(&mut self, id: u64, sig: &str, offset: usize, len: usize) -> Result<Value> {
        let count = PAGE.min(len.saturating_sub(offset));
        if count == 0 {
            return Ok(json!([]));
        }
        let mut b = arg(id, self.w.object);
        b.int(offset as i32);
        b.int(count as i32);
        let mut r = self.w.call(13, 2, &b)?;
        let component = r.byte()?;
        let mut items = vec![];
        for i in 0..r.count()? {
            let v = Raw::read(&mut r, self.w.object, Some(component))?;
            items.push(self.render(&format!("[{}]", offset + i), sig, v)?)
        }
        Ok(Value::Array(items))
    }
    // Follow only known JDK layouts. A map can have long collision chains or
    // large empty bucket ranges. Fetch buckets in chunks, stop at the page end.
    fn entries(&mut self, id: u64, sig: &str, fields: &[Field], offset: usize) -> Result<Value> {
        let read = self.read_fields(id, fields)?;
        let get = |key: &str| {
            fields
                .iter()
                .zip(&read)
                .find(|(f, _)| f.label == key)
                .map_or(0, |(_, v)| v.bits)
        };
        let size = get("size") as usize;
        if offset >= size {
            return Ok(json!([]));
        }
        let list = sig == "Ljava/util/LinkedList;";
        let hash = sig == "Ljava/util/HashMap;";
        let mut node = get(if list { "first" } else { "head" });
        let table = get("table");
        let buckets = if hash && table != 0 {
            self.array_length(table)?
        } else {
            0
        };
        let mut index = 0usize;
        let mut heads = std::collections::VecDeque::new();
        let mut schemas = HashMap::new();
        let mut items = vec![];
        let started = std::time::Instant::now();
        for i in 0..size.min(offset + PAGE) {
            while node == 0 {
                if let Some(next) = heads.pop_front() {
                    node = next;
                    break;
                }
                if index >= buckets {
                    return Err("集合结构在修改中，暂时无法读取".into());
                }
                let chunk = 1024.min(buckets - index);
                let mut b = arg(table, self.w.object);
                b.int(index as i32);
                b.int(chunk as i32);
                let mut r = self.w.call(13, 2, &b)?;
                let component = r.byte()?;
                for _ in 0..r.count()? {
                    let head = Raw::read(&mut r, self.w.object, Some(component))?.bits;
                    if head != 0 {
                        heads.push_back(head)
                    }
                }
                index += chunk;
                if started.elapsed().as_secs() >= 3 {
                    return Err("集合过大，读取超时".into());
                }
            }
            if started.elapsed().as_secs() >= 3 {
                return Err("集合过大，读取超时".into());
            }
            let (class, _) = self.object_type(node)?;
            if let std::collections::hash_map::Entry::Vacant(entry) = schemas.entry(class) {
                entry.insert(self.fields(class)?);
            }
            let schema = &schemas[&class];
            let values = self.read_fields(node, schema)?;
            let field = |key: &str| {
                schema
                    .iter()
                    .zip(&values)
                    .find(|(f, _)| f.label == key)
                    .map(|(_, v)| *v)
                    .ok_or("不支持的集合布局")
            };
            node = field(if list || hash { "next" } else { "after" })?.bits;
            if i < offset {
                continue;
            }
            let label = if list {
                format!("[{i}]")
            } else {
                let key = self.render("", "Ljava/lang/Object;", field("key")?)?;
                key["value"].as_str().unwrap_or_default().to_owned()
            };
            let val = field(if list { "item" } else { "value" })?;
            items.push(self.render(&label, "Ljava/lang/Object;", val)?);
        }
        Ok(Value::Array(items))
    }
    pub(in super::super) fn expand(&mut self, object: &str, offset: i32) -> Result<Value> {
        let offset = usize::try_from(offset).map_err(|_| "无效的分页偏移")?;
        let id = parse_id(object)?;
        let (class, sig) = self.object_type(id)?;
        if let Some(element) = sig.strip_prefix('[') {
            let length = self.array_length(id)?;
            return self.array_page(id, element, offset, length);
        }
        let fields = self.fields(class)?;
        if matches!(
            sig.as_str(),
            "Ljava/util/LinkedList;" | "Ljava/util/HashMap;" | "Ljava/util/LinkedHashMap;"
        ) {
            return self.entries(id, &sig, &fields, offset);
        }
        // Show logical elements for array-backed lists, hiding spare capacity.
        let backing = match sig.as_str() {
            "Ljava/util/ArrayList;" => Some("elementData"),
            "Ljava/util/Arrays$ArrayList;" => Some("a"),
            "Ljava/util/ImmutableCollections$ListN;" => Some("elements"),
            _ => None,
        };
        if let Some(key) = backing {
            let data = self.read_fields(id, &fields)?;
            let get = |s: &str| {
                fields
                    .iter()
                    .zip(&data)
                    .find(|(f, _)| f.label == s)
                    .map(|(_, v)| v.bits)
            };
            if let Some(array) = get(key).filter(|n| *n != 0) {
                let length = self
                    .array_length(array)?
                    .min(get("size").unwrap_or(u64::MAX) as usize);
                return self.array_page(array, "Ljava/lang/Object;", offset, length);
            }
        }
        let fields = fields.get(offset..).unwrap_or_default();
        let fields = &fields[..PAGE.min(fields.len())];
        let mut out = vec![];
        for (field, raw) in fields.iter().zip(self.read_fields(id, fields)?) {
            out.push(self.render(&field.label, &field.sig, raw)?)
        }
        Ok(Value::Array(out))
    }
}
