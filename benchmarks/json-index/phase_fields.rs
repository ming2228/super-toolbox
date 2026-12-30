// Benchmark-only projection of price.mjs orders. The input is valid compact
// JSON with unescaped keys and product names. Other strings may contain escapes.
use crate::{index::Scan, phase_expr::Row};
use std::{collections::HashMap, rc::Rc, str::from_utf8};

const ROOT_RECORD: usize = 13;

struct Order {
    price: f64,
    id: u32,
    attrs: u32,
}

#[derive(Hash, Eq, PartialEq)]
struct Attributes {
    name: String,
    tags: u32,
    shop: u32,
    valid: bool,
}

#[derive(Default)]
struct Projection {
    rows: Vec<Order>,
    attrs: Vec<Rc<Attributes>>,
    codes: HashMap<Rc<Attributes>, u32>,
}

impl Projection {
    fn intern(&mut self, name: &str, tags: u32, shop: u32, valid: bool) -> u32 {
        // Repeated adjacent values need neither allocation nor hashing.
        if let Some(last) = self.rows.last() {
            let a = &self.attrs[last.attrs as usize];
            if a.name == name && a.tags == tags && a.shop == shop && a.valid == valid {
                return last.attrs;
            }
        }
        let key = Rc::new(Attributes {
            name: name.into(),
            tags,
            shop,
            valid,
        });
        *self.codes.entry(key.clone()).or_insert_with(|| {
            self.attrs.push(key);
            (self.attrs.len() - 1) as u32
        })
    }

    fn push(&mut self, bytes: &[u8]) {
        let mut p = Cursor(bytes);
        let (mut price, mut id, mut name, mut tags, mut shop, mut valid) = Default::default();
        p.object(|key, value| match key {
            b"price" => price = Some(value.scalar().parse().unwrap()),
            b"id" => id = Some(value.scalar().parse().unwrap()),
            b"name" => {
                let raw = value.string();
                assert!(!raw.contains(&b'\\'), "expected unescaped fixture name");
                name = Some(from_utf8(raw).unwrap());
            }
            b"tags" => tags = Some(value.array_len()),
            b"info" => value.object(|key, v| match key {
                b"shop" => shop = Some(v.scalar().parse().unwrap()),
                _ => v.skip(),
            }),
            b"valid" => valid = Some(value.scalar().parse().unwrap()),
            _ => value.skip(),
        });
        let attrs = self.intern(name.unwrap(), tags.unwrap(), shop.unwrap(), valid.unwrap());
        self.rows.push(Order {
            price: price.unwrap(),
            id: id.unwrap(),
            attrs,
        });
    }
}

// Consume one value at a time so field names inside unrelated objects,
// arrays and strings cannot be mistaken for order properties.
struct Cursor<'a>(&'a [u8]);

impl<'a> Cursor<'a> {
    fn string(&mut self) -> &'a [u8] {
        assert_eq!(self.0[0], b'"');
        let mut i = 1;
        while self.0[i] != b'"' {
            i += 1 + usize::from(self.0[i] == b'\\');
        }
        let s = &self.0[1..i];
        self.0 = &self.0[i + 1..];
        s
    }

    fn scalar(&mut self) -> &'a str {
        let end = self
            .0
            .iter()
            .position(|c| matches!(c, b',' | b']' | b'}'))
            .unwrap();
        let (raw, rest) = self.0.split_at(end);
        self.0 = rest;
        from_utf8(raw).unwrap()
    }

    fn object(&mut self, mut visit: impl FnMut(&'a [u8], &mut Self)) {
        assert_eq!(self.0[0], b'{');
        self.0 = &self.0[1..];
        while self.0[0] != b'}' {
            let key = self.string();
            assert_eq!(self.0[0], b':');
            self.0 = &self.0[1..];
            visit(key, self);
            if self.0[0] == b',' {
                self.0 = &self.0[1..];
            }
        }
        self.0 = &self.0[1..];
    }

    fn array_len(&mut self) -> u32 {
        assert_eq!(self.0[0], b'[');
        self.0 = &self.0[1..];
        let mut n = 0;
        while self.0[0] != b']' {
            self.skip();
            n += 1;
            if self.0[0] == b',' {
                self.0 = &self.0[1..];
            }
        }
        self.0 = &self.0[1..];
        n
    }

    fn skip(&mut self) {
        match self.0[0] {
            b'"' => {
                self.string();
            }
            b'{' => self.object(|_, v| v.skip()),
            b'[' => {
                self.array_len();
            }
            _ => {
                self.scalar();
            }
        }
    }
}

#[derive(Default)]
pub struct Fields {
    root: Scan,
    data: Projection,
    pos: usize,
    partial: Vec<u8>,
}

impl Fields {
    pub fn feed(&mut self, stage: usize, buf: &[u8]) {
        if stage == 0 {
            return self.root.push(buf);
        }
        assert_eq!(stage, 1);
        let count = self.len();
        if self.pos == 0 {
            self.data.rows.reserve_exact(count);
        }
        let limit = self.pos + buf.len();
        while self.data.rows.len() < count {
            let record = &self.root.rows[self.data.rows.len() * ROOT_RECORD..];
            let start = u32::from_le_bytes(record[..4].try_into().unwrap()) as usize;
            if start >= limit {
                break;
            }
            let end = start + u32::from_le_bytes(record[4..8].try_into().unwrap()) as usize;
            let bytes = &buf[start.saturating_sub(self.pos)..end.min(limit) - self.pos];
            if end > limit {
                self.partial.extend_from_slice(bytes);
                break;
            }
            if self.partial.is_empty() {
                self.data.push(bytes);
            } else {
                self.partial.extend_from_slice(bytes);
                self.data.push(&self.partial);
                self.partial.clear();
            }
        }
        self.pos = limit;
    }

    pub fn len(&self) -> usize {
        self.root.rows.len() / ROOT_RECORD
    }

    pub fn row(&self, i: usize) -> Row<'_> {
        let order = &self.data.rows[i];
        let a = &self.data.attrs[order.attrs as usize];
        Row {
            price: order.price,
            id: order.id,
            valid: a.valid,
            name: &a.name,
            tags: a.tags,
            shop: a.shop,
            index: i as u32,
            length: self.len() as u32,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn projects_only_requested_paths_across_chunks() {
        let first = r#"{"content":"\"price\":13\n","info":{"price":12,"extra":{"shop":90},"shop":11},"tags":["x,y",{},["]"]],"id":21,"name":"茶😀","price":-2.75,"valid":false}"#;
        let second = r#"{"price":1e2,"id":42,"name":"B","shop":12,"tags":[],"valid":true,"info":{"shop":14,"price":7}}"#;
        let input = format!("[{first},{first},{second},{first}]");
        for size in [1, 3, 16, first.len() + 1, input.len()] {
            let mut f = Fields::default();
            for chunk in input.as_bytes().chunks(5) {
                f.feed(0, chunk);
            }
            assert_eq!(f.len(), 4);
            for chunk in input.as_bytes().chunks(size) {
                f.feed(1, chunk);
            }
            assert_eq!(f.data.attrs.len(), 2);
            for i in 0..4 {
                let r = f.row(i);
                assert_eq!((r.index, r.length), (i as u32, 4));
                let expected = if i == 2 {
                    (100., 42, true, "B", 0, 14)
                } else {
                    (-2.75, 21, false, "茶😀", 3, 11)
                };
                assert_eq!((r.price, r.id, r.valid, r.name, r.tags, r.shop), expected);
            }
        }
    }
}
