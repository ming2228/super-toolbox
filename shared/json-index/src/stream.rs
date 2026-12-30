//! Validate and frame root members. Both passes validate the entire input,
//! including strings discarded by projection. Byte spans always refer to the
//! original input, including when the evaluator sees only selected fields.
use crate::{projection::Projection, Plan};
use std::collections::HashSet;

pub(crate) const MAX_BYTES: usize = 8 << 20;
const MAX_KEY_BYTES: usize = 8 << 20;
const MAX_ROOT_KEYS: usize = 500_000;
const MAX_DEPTH: usize = 128;
const MAX_NODES: usize = 65_536;

#[derive(Default, Clone, Copy)]
enum State {
    #[default]
    Root,
    First,
    Next,
    Colon,
    Value,
    Key,
    Text,
    Atom(Literal),
    Separator,
    Done,
    Failed,
}

// Validate numbers without buffering or rounding discarded numeric tokens.
#[derive(Clone, Copy)]
enum Literal {
    Keyword(&'static [u8]),
    Minus,
    Zero,
    Integer,
    Dot,
    Fraction,
    Exponent,
    Sign,
    Digits,
}
impl Literal {
    fn start(b: u8) -> Result<Self, String> {
        use Literal::*;
        Ok(match b {
            b'n' => Keyword(b"ull"),
            b'f' => Keyword(b"alse"),
            b't' => Keyword(b"rue"),
            b'-' => Minus,
            b'0' => Zero,
            b'1'..=b'9' => Integer,
            _ => return Err("expected JSON value".into()),
        })
    }
    fn next(self, b: u8) -> Result<Self, String> {
        use Literal::*;
        Ok(match (self, b) {
            (Keyword([first, rest @ ..]), _) if b == *first => Keyword(rest),
            (Minus, b'0') => Zero,
            (Minus, b'1'..=b'9') | (Integer, b'0'..=b'9') => Integer,
            (Zero | Integer, b'.') => Dot,
            (Dot | Fraction, b'0'..=b'9') => Fraction,
            (Zero | Integer | Fraction, b'e' | b'E') => Exponent,
            (Exponent, b'+' | b'-') => Sign,
            (Exponent | Sign | Digits, b'0'..=b'9') => Digits,
            _ => return Err("invalid JSON literal".into()),
        })
    }
    fn finished(self) -> bool {
        use Literal::*;
        matches!(self, Keyword([]) | Zero | Integer | Fraction | Digits)
    }
}

// Check escapes, surrogate pairs and UTF-8 even across input boundaries,
// without buffering a possibly very large string.
#[derive(Default, Clone, Copy)]
enum StringState {
    #[default]
    Plain,
    Escape,
    Hex(u16, u8, bool),
    LowSlash,
    LowU,
    Continuation(u8, u8, u8),
}
impl StringState {
    fn accept(&mut self, b: u8) -> Result<bool, String> {
        use StringState::*;
        *self = match (*self, b) {
            (Plain, b'"') => return Ok(true),
            (Plain, b'\\') => Escape,
            (Plain, 32..=127) => Plain,
            (Plain, 194..=223) => Continuation(1, 128, 191),
            (Plain, 224) => Continuation(2, 160, 191),
            (Plain, 237) => Continuation(2, 128, 159),
            (Plain, 225..=236 | 238..=239) => Continuation(2, 128, 191),
            (Plain, 240) => Continuation(3, 144, 191),
            (Plain, 241..=243) => Continuation(3, 128, 191),
            (Plain, 244) => Continuation(3, 128, 143),
            (Continuation(n, lo, hi), _) if (lo..=hi).contains(&b) => {
                if n == 1 {
                    Plain
                } else {
                    Continuation(n - 1, 128, 191)
                }
            }
            (Escape, b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't') => Plain,
            (Escape, b'u') => Hex(0, 4, false),
            (LowSlash, b'\\') => LowU,
            (LowU, b'u') => Hex(0, 4, true),
            (Hex(v, n, low), _) => {
                let v = (v << 4) | (b as char).to_digit(16).ok_or("invalid Unicode escape")? as u16;
                match (n, low, v) {
                    (2.., _, _) => Hex(v, n - 1, low),
                    (_, true, 0xdc00..=0xdfff) => Plain,
                    (_, false, 0xd800..=0xdbff) => LowSlash,
                    (_, true, _) | (_, false, 0xdc00..=0xdfff) => {
                        return Err("unpaired surrogate".into())
                    }
                    _ => Plain,
                }
            }
            _ => return Err("invalid JSON string".into()),
        };
        Ok(false)
    }
}

// A Unicode scalar consumes one UTF-16 unit except for four-byte UTF-8.
#[derive(Default)]
struct TextLength {
    bytes: usize,
    chars: usize,
    units: usize,
}
impl TextLength {
    fn observe(&mut self, before: StringState, after: StringState, b: u8) {
        use StringState::*;
        let width = match (before, after) {
            (Plain, Plain) | (Escape, Plain) => 1,
            (Plain, Continuation(n, ..)) => n as usize + 1,
            (Hex(_, 1, true), Plain) => 4,
            (Hex(v, 1, false), Plain) => {
                let scalar = (v << 4) | (b as char).to_digit(16).unwrap() as u16;
                match scalar {
                    0..=0x7f => 1,
                    0x80..=0x7ff => 2,
                    _ => 3,
                }
            }
            _ => return,
        };
        self.bytes += width;
        self.chars += 1;
        self.units += 1 + usize::from(width == 4);
    }
}

#[derive(Default)]
struct Frame {
    keys: Option<HashSet<String>>,
    key_bytes: usize,
    id: Option<usize>,
    field: Option<usize>,
    count: usize,
    has_null: bool,
}

#[derive(Default)]
pub struct Stream {
    state: State,
    string: StringState,
    stack: Vec<Frame>,
    object: bool,
    key: Option<String>,
    key_bytes: usize,
    nested_keys: usize,
    nested_bytes: usize,
    raw: Vec<u8>,
    token: Vec<u8>,
    nodes: usize,
    offset: u64,
    member_start: u32,
    start: u32,
    count: usize,
    scan_only: bool,
    projected: bool,
    projection: Projection,
    scalar: Option<usize>,
    measured: Option<(usize, TextLength)>,
    dynamic: bool,
}

fn space(b: u8) -> bool {
    matches!(b, b' ' | b'\n' | b'\r' | b'\t')
}

impl Stream {
    pub fn scan() -> Self {
        Self {
            scan_only: true,
            ..Self::default()
        }
    }
    pub fn project(filter: &Plan, sort: &Plan) -> Self {
        Self {
            projection: Projection::new(filter, sort),
            dynamic: matches!(filter, Plan::Original) || matches!(sort, Plan::Original),
            ..Self::default()
        }
    }
    pub fn fused(filter: &Plan, sort: &Plan) -> Self {
        // No raw buffer in this pass. If a value needs the sandbox, prepare
        // starts the regular second pass after validating the complete input.
        Self {
            scan_only: true,
            ..Self::project(filter, sort)
        }
    }
    pub fn is_object(&self) -> bool {
        self.object
    }
    pub fn count(&self) -> usize {
        self.count
    }
    pub fn finish(&self) -> Result<(), String> {
        match self.state {
            State::Done => Ok(()),
            State::Failed => Err(format!("failed JSON stream at byte {}", self.offset)),
            _ => Err(format!("incomplete JSON at byte {}", self.offset)),
        }
    }
    pub fn feed<F>(&mut self, bytes: &[u8], mut emit: F) -> Result<(), String>
    where
        F: FnMut(Option<&str>, [u32; 3], &str, Option<&Projection>) -> Result<(), String>,
    {
        if bytes.len() as u64 + self.offset > u32::MAX as u64 {
            self.state = State::Failed;
            return Err("JSON source exceeds 32-bit byte offsets".into());
        }
        for &b in bytes {
            if let Err(error) = self.step(b, &mut emit) {
                self.state = State::Failed;
                return Err(format!("byte {}: {error}", self.offset));
            }
            self.offset += 1;
        }
        Ok(())
    }
    fn overflow(&mut self) -> Result<(), String> {
        if self.dynamic {
            return Err(
                "动态脚本需要完整成员，单条不能超过 8 MiB 或 65536 个节点，请改用静态字段路径"
                    .into(),
            );
        }
        self.projected = true;
        self.raw.clear();
        Ok(())
    }
    fn push(&mut self, b: u8) -> Result<(), String> {
        if !self.scan_only && !self.projected {
            if self.raw.len() == MAX_BYTES {
                return self.overflow();
            }
            self.raw.push(b);
        }
        Ok(())
    }
    fn open(&mut self, b: u8, id: Option<usize>) -> Result<(), String> {
        if self.stack.len() == MAX_DEPTH {
            return Err("JSON too deep".into());
        }
        let keys = match b {
            b'[' => None,
            b'{' => Some(HashSet::new()),
            _ => return Err("expected JSON array or object".into()),
        };
        self.stack.push(Frame {
            keys,
            id,
            ..Frame::default()
        });
        self.state = State::First;
        Ok(())
    }
    fn read_key(&mut self) -> Result<(), String> {
        let key = serde_json::from_slice::<String>(&self.token).map_err(|e| e.to_string())?;
        self.token.clear();
        let root = self.stack.len() == 1;
        let frame = self.stack.last_mut().unwrap();
        let keys = frame.keys.as_mut().unwrap();
        if root {
            self.key_bytes += key.len();
            if self.key_bytes > MAX_KEY_BYTES || keys.len() >= MAX_ROOT_KEYS {
                return Err("root key budget exceeded".into());
            }
            if keys.contains(&key) {
                return Err("duplicate root key".into());
            }
            self.key = Some(key);
        } else {
            if matches!(
                key.as_str(),
                "$serde_json::private::Number" | "$serde_json::private::RawValue"
            ) {
                return Err("ambiguous reserved field".into());
            }
            self.nested_keys += 1;
            self.nested_bytes += key.len();
            frame.key_bytes += key.len();
            if self.nested_keys > MAX_ROOT_KEYS || self.nested_bytes > MAX_KEY_BYTES {
                return Err("nested key budget exceeded".into());
            }
            frame.field = frame.id.and_then(|id| self.projection.field(id, &key));
            if !keys.insert(key) {
                return Err("duplicate nested key".into());
            }
        }
        self.state = State::Colon;
        Ok(())
    }
    fn complete<F>(&mut self, end: u32, emit: &mut F) -> Result<(), String>
    where
        F: FnMut(Option<&str>, [u32; 3], &str, Option<&Projection>) -> Result<(), String>,
    {
        self.scalar = None;
        if self.stack.len() == 1 {
            let value = std::str::from_utf8(&self.raw).map_err(|e| e.to_string())?;
            emit(
                self.key.as_deref(),
                [self.member_start, self.start, end],
                value,
                (!self.dynamic).then_some(&self.projection),
            )?;
            if let Some(keys) = self.stack.last_mut().unwrap().keys.as_mut() {
                keys.insert(self.key.take().unwrap());
            }
            self.count += 1;
            self.raw.clear();
            self.nodes = 0;
            self.projection.reset();
            self.projected = false;
        }
        self.state = State::Separator;
        Ok(())
    }
    fn step<F>(&mut self, b: u8, emit: &mut F) -> Result<(), String>
    where
        F: FnMut(Option<&str>, [u32; 3], &str, Option<&Projection>) -> Result<(), String>,
    {
        use State::*;
        let pos = self.offset as u32;
        let nested = self.stack.len() > 1;
        match self.state {
            Key => {
                if self.token.len() == MAX_KEY_BYTES {
                    return Err("JSON key exceeds 8 MiB".into());
                }
                if nested {
                    self.push(b)?;
                }
                self.token.push(b);
                if self.string.accept(b)? {
                    self.read_key()?;
                }
                return Ok(());
            }
            Text => {
                self.push(b)?;
                if let Some(id) = self.scalar {
                    self.projection.push(id, b)?;
                }
                let before = self.string;
                if self.string.accept(b)? {
                    if let Some((id, n)) = self.measured.take() {
                        self.projection.text_length(id, n.bytes, n.chars, n.units);
                    }
                    self.complete(pos + 1, emit)?;
                } else if let Some((_, n)) = &mut self.measured {
                    n.observe(before, self.string, b);
                }
                return Ok(());
            }
            Atom(literal) => {
                if !space(b) && !matches!(b, b',' | b']' | b'}') {
                    self.state = Atom(literal.next(b)?);
                    self.push(b)?;
                    if let Some(id) = self.scalar {
                        self.projection.push(id, b)?;
                    }
                    return Ok(());
                }
                if !literal.finished() {
                    return Err("incomplete JSON literal".into());
                }
                self.complete(pos, emit)?;
            }
            Failed => return Err("failed JSON stream".into()),
            _ => {}
        }
        if nested {
            self.push(b)?;
        }
        if space(b) {
            return Ok(());
        }
        match self.state {
            Root => {
                self.object = b == b'{';
                return self.open(b, None);
            }
            First | Separator if matches!(b, b'}' | b']') => {
                let frame = self.stack.pop().unwrap();
                if frame.keys.is_some() != (b == b'}') {
                    return Err("mismatched delimiter".into());
                }
                if self.stack.is_empty() {
                    self.state = Done;
                    return Ok(());
                }
                if let Some(keys) = frame.keys {
                    self.nested_keys -= keys.len();
                    self.nested_bytes -= frame.key_bytes;
                }
                if let Some(id) = frame.id {
                    self.projection
                        .container(id, b == b']', frame.count, frame.has_null);
                }
                return self.complete(pos + 1, emit);
            }
            First | Next => {
                if !nested {
                    self.member_start = pos;
                }
                if self.stack.last().unwrap().keys.is_some() {
                    if b != b'"' {
                        return Err("expected object key".into());
                    }
                    self.token.push(b);
                    self.state = Key;
                    return Ok(());
                }
            }
            Colon if b == b':' => {
                self.state = Value;
                return Ok(());
            }
            Separator if b == b',' => {
                self.state = Next;
                return Ok(());
            }
            Value => {}
            _ => return Err("unexpected JSON token".into()),
        }
        let id = if !nested {
            self.start = pos;
            self.push(b)?;
            self.projection.root()
        } else {
            let frame = self.stack.last_mut().unwrap();
            let id = if frame.keys.is_some() {
                frame.field.take()
            } else {
                frame
                    .id
                    .and_then(|id| self.projection.index(id, frame.count))
            };
            frame.count += 1;
            frame.has_null |= b == b'n';
            id
        };
        self.nodes += 1;
        if self.nodes == MAX_NODES + 1 && !self.scan_only {
            self.overflow()?;
        }
        if matches!(b, b'{' | b'[') {
            return self.open(b, id);
        }
        if b == b'"' {
            if let Some(id) = id.filter(|&id| !self.projection.needs_text(id)) {
                self.measured = Some((id, TextLength::default()));
                self.state = Text;
                return Ok(());
            }
        }
        self.scalar = id;
        if let Some(id) = id {
            self.projection.push(id, b)?;
        }
        self.state = match b {
            b'"' => Text,
            _ => Atom(Literal::start(b)?),
        };
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    fn parse(bytes: &[u8]) -> Result<usize, String> {
        let mut stream = Stream::project(&Plan::Original, &Plan::Skip);
        for chunk in bytes.chunks(257) {
            stream.feed(chunk, |_, _, _, _| Ok(()))?;
        }
        stream.finish()?;
        Ok(stream.count())
    }

    #[test]
    fn offsets_keys_raw_text_and_boundaries() {
        let nested = r#"{ "a": [ 3, null, "},\"\\", true ], "b": {"a":1} }"#;
        let huge = "-123456789012345678901234567890.001e+999";
        let input = format!(r#" {{ "茶\uD83D\uDE00" : {nested} , "": {huge} , "c": "文字" }} "#);
        for size in 1..=input.len() {
            let mut s = Stream::default();
            let mut rows = vec![];
            for chunk in input.as_bytes().chunks(size) {
                s.feed(chunk, |key, [_, offset, _], value, _| {
                    assert_eq!(input.find(value), Some(offset as usize));
                    rows.push((key.unwrap().to_owned(), value.to_owned()));
                    Ok(())
                })
                .unwrap();
            }
            s.finish().unwrap();
            assert!(s.is_object());
            assert_eq!(s.count(), 3);
            assert_eq!(
                rows,
                [
                    ("茶😀".into(), nested.into()),
                    ("".into(), huge.into()),
                    ("c".into(), "\"文字\"".into())
                ]
            );
        }
        let mut s = Stream::default();
        let mut rows = Vec::new();
        for chunk in b"[false,\n [1,2],null,  { } ]".chunks(1) {
            s.feed(chunk, |key, [_, offset, _], value, _| {
                assert!(key.is_none());
                rows.push((offset, value.to_owned()));
                Ok(())
            })
            .unwrap();
        }
        s.finish().unwrap();
        assert!(!s.is_object());
        assert_eq!(
            rows,
            [
                (1, "false".into()),
                (9, "[1,2]".into()),
                (15, "null".into()),
                (22, "{ }".into())
            ]
        );
        assert_eq!(parse(b"[]\r\n"), Ok(0));
        assert_eq!(parse(b" { }"), Ok(0));
    }

    #[test]
    fn rejects_invalid_json_and_duplicates() {
        for input in [
            "",
            "1",
            "[",
            "{",
            "{}[]",
            "[1,]",
            "[1 2]",
            "[,]",
            "[[}]",
            "[falsee]",
            "[01]",
            "[1.]",
            "[-]",
            "[+1]",
            "[2e-]",
            "[NaN]",
            "[\"x\n\"]",
            r#"["\j"]"#,
            r#"["\udfff"]"#,
            r#"["\uDE"]"#,
            r#"{"a":1,"\u0061":2}"#,
            r#"[{"a":1,"a":2}]"#,
            r#"[{"a":[{"x":1,"\u0078":2}]}]"#,
            r#"{"a":}"#,
            r#"{"a" 1}"#,
            r#"{"a":1,}"#,
            r#"{"a":1,"b":"#,
        ] {
            assert!(parse(input.as_bytes()).is_err(), "{input:?}");
        }
        assert!(parse(b"[\"\xff\"]").is_err());
        let mut s = Stream::default();
        let error = s
            .feed(b"[1,2]", |_, _, _, _| Err("stop".into()))
            .unwrap_err();
        assert!(error.contains("stop"));
        assert!(s.finish().is_err());
        assert_eq!(s.count(), 0);
    }

    #[test]
    fn bounded_members_and_keys() {
        for depth in [MAX_DEPTH, MAX_DEPTH + 1] {
            let input = "[".repeat(depth) + &"]".repeat(depth);
            assert_eq!(parse(input.as_bytes()).is_ok(), depth == MAX_DEPTH);
        }
        for n in [MAX_NODES - 1, MAX_NODES] {
            let input = format!("[[{}0]]", "0,".repeat(n - 1));
            assert_eq!(parse(input.as_bytes()).is_ok(), n == MAX_NODES - 1);
        }
        for n in [MAX_BYTES - 2, MAX_BYTES - 1] {
            let input = format!("[\"{}\"]", "x".repeat(n));
            assert_eq!(parse(input.as_bytes()).is_ok(), n == MAX_BYTES - 2);
        }
        let mut s = Stream {
            key_bytes: MAX_KEY_BYTES - 1,
            ..Stream::default()
        };
        s.feed(br#"{"a":0,"#, |_, _, _, _| Ok(())).unwrap();
        assert!(s.feed(br#""b":0}"#, |_, _, _, _| Ok(())).is_err());
    }
}
