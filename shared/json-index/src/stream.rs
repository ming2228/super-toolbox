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

// Compare a complete delimiter + quoted field + colon in one byte comparison.
// The first object has already passed decoding and duplicate-key validation.
struct Field {
    prefix: String,
    id: Option<usize>,
}
impl Field {
    // Fixed-size comparisons lower to word loads even on wasm32. Overlap
    // the last word for odd lengths, checking every byte without padding.
    #[inline]
    fn strip<'a>(&self, bytes: &'a [u8]) -> Option<&'a [u8]> {
        let prefix = self.prefix.as_bytes();
        let (head, rest) = bytes.split_at_checked(prefix.len())?;
        let same = match prefix.len() {
            4..=7 => head[..4] == prefix[..4] && head.last_chunk::<4>() == prefix.last_chunk::<4>(),
            8..=16 => {
                head[..8] == prefix[..8] && head.last_chunk::<8>() == prefix.last_chunk::<8>()
            }
            17..=24 => {
                head[..16] == prefix[..16] && head.last_chunk::<8>() == prefix.last_chunk::<8>()
            }
            _ => head == prefix,
        };
        same.then_some(rest)
    }

    fn name(&self) -> &str {
        &self.prefix[2..self.prefix.len() - 2]
    }
}

// Return the number of bytes to inspect before the next control character,
// quote or escape. The low byte of u64 comes first. Subtraction can propagate
// a borrow into a later lane, but never produces an earlier false match.
#[inline]
fn special(chunk: &[u8], ascii_only: bool) -> usize {
    const ONES: u64 = 0x0101010101010101;
    const HIGH: u64 = 0x8080808080808080;
    let w = u64::from_le_bytes(chunk[..8].try_into().unwrap());
    let quote = w ^ (ONES * b'"' as u64);
    let slash = w ^ (ONES * b'\\' as u64);
    let bits = (if ascii_only { w } else { 0 })
        | (quote.wrapping_sub(ONES) & !quote)
        | (slash.wrapping_sub(ONES) & !slash)
        | (w.wrapping_sub(ONES * 32) & !w);
    ((bits & HIGH).trailing_zeros() / 8) as usize
}

// Scan a string within a complete compact row. UTF-8 is checked for the
// whole borrowed row before it can be emitted. Escapes with surrogate state
// are left to the incremental validator.
#[inline]
fn string_end(mut bytes: &[u8]) -> Option<usize> {
    let size = bytes.len();
    bytes = &bytes[1..];
    loop {
        while bytes.len() >= 8 {
            let n = special(bytes, false);
            bytes = &bytes[n..];
            if n != 8 {
                break;
            }
        }
        match bytes.first()? {
            b'"' => return Some(size - bytes.len() + 1),
            b'\\' => match bytes.get(1)? {
                b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => bytes = &bytes[2..],
                _ => return None,
            },
            0..=31 => return None,
            _ => bytes = &bytes[1..],
        }
    }
}

#[inline]
fn scalar_end(bytes: &[u8]) -> Option<usize> {
    match bytes.first()? {
        b'"' if bytes.get(1) == Some(&b'"') => Some(2),
        b'"' => string_end(bytes),
        b'n' if bytes.starts_with(b"null") => Some(4),
        b't' if bytes.starts_with(b"true") => Some(4),
        b'f' if bytes.starts_with(b"false") => Some(5),
        b'0'..=b'9' if matches!(bytes.get(1), Some(b',' | b'}')) => Some(1),
        b'0'..=b'9' | b'-' => {
            let mut literal = Literal::start(bytes[0]).ok()?;
            for (i, &b) in bytes.iter().enumerate().skip(1) {
                if matches!(b, b',' | b'}') {
                    return literal.finished().then_some(i);
                }
                literal = literal.next(b).ok()?;
            }
            None
        }
        _ => None,
    }
}

#[derive(Default)]
pub struct Stream {
    state: State,
    string: StringState,
    stack: Vec<Frame>,
    // A bounded prefix learned from the first record. Only byte-identical
    // unescaped names can bypass key decoding, and only in the same order.
    schema: Vec<Field>,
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
    #[cfg(any(target_arch = "wasm32", test))]
    row_breaks: usize,
    #[cfg(any(target_arch = "wasm32", test))]
    uniform: usize,
    #[cfg(any(target_arch = "wasm32", test))]
    pub(crate) line_bytes: Option<Vec<u8>>,
    #[cfg(any(target_arch = "wasm32", test))]
    pub(crate) line_pair: u16,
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
            dynamic: matches!(filter, Plan::Original | Plan::Ir(_))
                || matches!(sort, Plan::Original | Plan::Ir(_)),
            ..Self::default()
        }
    }
    pub fn fused(filter: &Plan, sort: &Plan) -> Self {
        // IR needs the current raw member. Static plans only need projections.
        let mut stream = Self::project(filter, sort);
        stream.scan_only = !stream.dynamic;
        stream
    }
    pub fn is_object(&self) -> bool {
        self.object
    }
    // Every nonempty container contributes separators plus two boundary
    // lines. Uniform records cost nothing, two counts take one bit per
    // member. Widen once for a third count. Very tall rows use line_batch.
    #[cfg(any(target_arch = "wasm32", test))]
    fn record_lines(&mut self, lines: usize) {
        if self.count == 0 {
            self.uniform = lines;
            return;
        }
        if self.uniform == lines {
            return;
        }
        let first = std::mem::take(&mut self.uniform);
        let Some(bytes) = self.line_bytes.as_mut() else {
            return;
        };
        if first > 255 || lines > 255 {
            self.line_bytes = None;
            self.line_pair = 0;
            return;
        }
        let n = lines as u8;
        if first != 0 {
            self.line_pair = u16::from_le_bytes([first as u8, n]);
            bytes.resize(self.count.div_ceil(8), 0);
        }
        if self.line_pair != 0 {
            let pair = self.line_pair.to_le_bytes();
            if n == pair[0] || n == pair[1] {
                if self.count % 8 == 0 {
                    bytes.push(0);
                }
                if n == pair[1] {
                    bytes[self.count / 8] |= 1 << (self.count % 8);
                }
                return;
            }
            bytes.resize(self.count, 0);
            for i in (0..self.count).rev() {
                bytes[i] = pair[((bytes[i / 8] >> (i % 8)) & 1) as usize];
            }
            self.line_pair = 0;
        }
        bytes.push(n);
    }
    #[cfg(any(target_arch = "wasm32", test))]
    pub fn uniform_lines(&self) -> usize {
        self.uniform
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
    // Speculate only at a root-array member boundary. The normal parser
    // owns all offsets and validation errors on a miss, including split input.
    fn compact_record<'a>(&mut self, input: &'a [u8]) -> Option<&'a str> {
        let input = &input[..input.len().min(MAX_BYTES)];
        let mut bytes = input;
        let mut has_null = false;
        for field in &self.schema {
            bytes = field.strip(bytes)?;
            let end = scalar_end(bytes)?;
            has_null |= bytes[0] == b'n';
            if let Some(id) = field.id {
                // Length-only queries need language-specific units.
                if bytes[0] == b'"' && !self.projection.needs_text(id) {
                    return None;
                }
                self.projection.extend(id, &bytes[..end]).ok()?;
            }
            bytes = &bytes[end..];
        }
        if bytes.first() != Some(&b'}') {
            return None;
        }
        let size = input.len() - bytes.len() + 1;

        let raw = std::str::from_utf8(&input[..size]).ok()?;
        if let Some(root) = self.projection.root() {
            self.projection
                .container(root, false, self.schema.len(), has_null)
        }
        Some(raw)
    }
    pub fn feed<F>(&mut self, bytes: &[u8], mut emit: F) -> Result<(), String>
    where
        F: FnMut(Option<&str>, [u32; 3], &str, Option<&Projection>) -> Result<(), String>,
    {
        if bytes.len() as u64 + self.offset > u32::MAX as u64 {
            self.state = State::Failed;
            return Err("JSON source exceeds 32-bit byte offsets".into());
        }
        let mut bytes = bytes;
        while let Some((&b, rest)) = bytes.split_first() {
            if b == b'{'
                && !self.object
                && self.stack.len() == 1
                && matches!(self.state, State::First | State::Next)
                && self.count > 0
                && !self.schema.is_empty()
            {
                if let Some(raw) = self.compact_record(bytes) {
                    let start = self.offset as u32;
                    let end = start + raw.len() as u32;
                    let projection = (!self.dynamic || self.projection.root().is_some())
                        .then_some(&self.projection);
                    if let Err(error) = emit(
                        None,
                        [start, start, end],
                        if self.scan_only { "" } else { raw },
                        projection,
                    ) {
                        self.state = State::Failed;
                        return Err(format!("byte {}: {error}", end - 1));
                    }
                    #[cfg(any(target_arch = "wasm32", test))]
                    self.record_lines(self.schema.len() + 2);
                    self.count += 1;
                    self.projection.reset();
                    self.offset = end as u64;
                    self.state = State::Separator;
                    bytes = &bytes[raw.len()..];
                    continue;
                }
                self.projection.reset();
            }
            let copy = !self.scan_only && !self.projected;
            if matches!(self.state, State::Key)
                && self.stack.len() == 2
                && self.token.len() == 1
                && self.count > 0
            {
                let frame = &mut self.stack[1];
                if let Some(field) = self.schema.get(frame.count) {
                    let name = field.name();
                    if frame.keys.as_ref().is_some_and(HashSet::is_empty)
                        && bytes.get(name.len()) == Some(&b'"')
                        && bytes.starts_with(name.as_bytes())
                        && (!copy || name.len() < MAX_BYTES - self.raw.len())
                    {
                        // At depth two there are no other open nested keys.
                        // The schema is bounded to 128 names of <= 128 bytes.
                        frame.field = field.id;
                        self.nested_keys += 1;
                        self.nested_bytes += name.len();
                        frame.key_bytes += name.len();
                        self.token.clear();
                        self.state = State::Colon;
                        let used = name.len() + 1;
                        if copy {
                            self.raw.extend_from_slice(&bytes[..used])
                        }
                        self.offset += used as u64;
                        bytes = &bytes[used..];
                        continue;
                    }
                }
            } else if matches!(self.state, State::Text)
                && matches!(self.string, StringState::Plain)
                && self.scalar.is_none()
                && self.measured.is_none()
                && bytes.len() >= 8
            {
                // For incomplete rows stop before non-ASCII too. UTF-8
                // sequences may cross the next input chunk.
                let mut n = 0;
                while bytes.len() - n >= 8 {
                    let k = special(&bytes[n..], true);
                    n += k;
                    if k < 8 {
                        break;
                    }
                }
                if copy {
                    n = n.min(MAX_BYTES - self.raw.len());
                    self.raw.extend_from_slice(&bytes[..n]);
                }
                if n > 0 {
                    self.offset += n as u64;
                    bytes = &bytes[n..];
                    continue;
                }
            }
            bytes = rest;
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
        let record = self.stack.len() == 2;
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
            if record {
                if self.count == 0
                    && frame.count == self.schema.len()
                    && frame.count < 128
                    && key.len() <= 128
                    && !key.bytes().any(|b| b < 32 || matches!(b, b'"' | b'\\'))
                {
                    let delimiter = if frame.count == 0 { '{' } else { ',' };
                    self.schema.push(Field {
                        prefix: format!("{delimiter}\"{key}\":"),
                        id: frame.field,
                    });
                } else if self.count != 0 && keys.is_empty() && frame.count > 0 {
                    // Schema divergence (or a split across input chunks). Check
                    // duplicates against the already accepted prefix as well.
                    keys.extend(
                        self.schema[..frame.count]
                            .iter()
                            .map(|f| f.name().to_owned()),
                    );
                }
            }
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
                // Mixed plans use both the original member (IR or fallback)
                // and a projected row for the static expression.
                (!self.dynamic || self.projection.root().is_some()).then_some(&self.projection),
            )?;
            if let Some(keys) = self.stack.last_mut().unwrap().keys.as_mut() {
                keys.insert(self.key.take().unwrap());
            }
            #[cfg(any(target_arch = "wasm32", test))]
            {
                self.record_lines(1 + self.row_breaks);
                self.row_breaks = 0;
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
                #[cfg(any(target_arch = "wasm32", test))]
                if frame.count != 0 {
                    self.row_breaks += frame.count + 1;
                }
                if frame.keys.is_some() {
                    self.nested_keys -= frame.count;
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
    fn compact_prefix_requires_exact_match() {
        for len in 4..=132 {
            let field = Field {
                prefix: "a".repeat(len),
                id: None,
            };
            let mut input = field.prefix.as_bytes().to_vec();
            assert_eq!(field.strip(&input[..len - 1]), None);
            input.push(b'0');
            assert_eq!(field.strip(&input), Some(&b"0"[..]));
            for i in 0..len {
                input[i] = b'b';
                assert_eq!(field.strip(&input), None);
                input[i] = b'a';
            }
        }
        assert_eq!(scalar_end(br#""","next":0"#), Some(2));
    }

    #[test]
    fn word_scanner_finds_first_special_lane() {
        for i in 0..8 {
            for b in 0..=u8::MAX {
                let mut lanes = *b" a!Zz09~";
                lanes[i] = b;
                for ascii_only in [false, true] {
                    let expected = lanes
                        .iter()
                        .position(|&x| {
                            x < 32 || matches!(x, b'"' | b'\\') || (ascii_only && x >= 128)
                        })
                        .unwrap_or(8);
                    assert_eq!(special(&lanes, ascii_only), expected);
                }
            }
        }
    }

    #[test]
    fn compact_and_split_rows_agree_on_tokens_and_raw_offsets() {
        let input = r#"[{"id":1,"s":"a","t":true},{"id":9007199254740993,"s":"汉𐐀\"123456789","t":false},{"id":-0.09E+10,"s":"\\x","t":null},{"id":3,"s":{"ok":true},"t":2},{"id":4,"s":"\ud83d\ude00","z":2},{"id":null,"s":null,"t":2}]"#;
        for width in 1..=input.len() {
            let mut stream = Stream::project(
                &Plan::new("javascript", "return item.id === 1", ""),
                &Plan::new("javascript", "return item.s", ""),
            );
            let mut values = vec![];
            for input_chunk in input.as_bytes().chunks(width) {
                stream
                    .feed(input_chunk, |key, [start, offset, end], raw, projection| {
                        assert!(key.is_none());
                        assert_eq!(start, offset);
                        assert_eq!(raw, &input[start as usize..end as usize]);
                        let p = projection.unwrap();
                        let token = |name| {
                            p.original_scalar(p.field(0, name).unwrap())
                                .map(str::to_owned)
                        };
                        values.push((token("id"), token("s")));
                        Ok(())
                    })
                    .unwrap();
            }
            stream.finish().unwrap();
            assert_eq!(values.len(), 6);
            for ((number, text), (a, b)) in values.iter().zip([
                ("1", Some(r#""a""#)),
                ("9007199254740993", Some(r#""汉𐐀\"123456789""#)),
                ("-0.09E+10", Some(r#""\\x""#)),
                ("3", None),
                ("4", Some(r#""\ud83d\ude00""#)),
                ("null", Some("null")),
            ]) {
                assert_eq!(number.as_deref(), Some(a));
                assert_eq!(text.as_deref(), b);
            }
        }
    }

    #[test]
    fn compact_rows_cannot_bypass_validation_or_stop() {
        for bad in [
            r#"{"a":1,"b":"123456789\q"}"#,
            r#"{"a":1,"b":"\ud800"}"#,
            r#"{"a":-01,"b":false}"#,
            r#"{"a":1e-,"b":false}"#,
            r#"{"a":1,"b":nullx}"#,
            r#"{"a":1,"b":true,"\u0062":0}"#,
            r#"{"a":1,"b":true,"a":null}"#,
            "{\"a\":1,\"b\":\"abcdefg\u{1f}xyz\"}",
        ] {
            assert!(
                parse(format!(r#"[{{"a":1,"b":2}},{bad}]"#).as_bytes()).is_err(),
                "{bad}"
            );
        }
        assert!(parse(b"[{\"a\":0},{\"a\":\"abcdefgh\xf0\x90\x80\"}]").is_err());
        let mut s = Stream::scan();
        s.feed(br#"[{"x":1},"#, |_, _, _, _| Ok(())).unwrap();
        let err = s
            .feed(br#"{"x":2}]"#, |_, _, _, _| Err("abort".into()))
            .unwrap_err();
        assert!(err.contains("abort"));
        assert_eq!(s.count(), 1);
        assert!(s.finish().is_err());
    }

    #[test]
    fn repeated_keys_keep_validation_and_offsets() {
        for (input, valid) in [
            (
                r#"[{"x":0,"y":1},{"x":2,"y":3},{"x":"ok","z":false}]"#,
                true,
            ),
            (r#"[{"x":1},{"x":0,"\u0078":2}]"#, false),
            (r#"[{"a":0,"b":1},{"a":2,"b":{"k":0},"z":0,"b":3}]"#, false),
            (r#"[{"x":1},{"x":"abc\q"}]"#, false),
            (r#"[{"":1,"茶":"a"},{"":false,"茶":"b"}]"#, true),
            (r#"[{"x":1,"y":0},{"y":1,"x":2},[],null,{"x":0}]"#, true),
        ] {
            for width in 1..=input.len() {
                let mut scan = Stream::scan();
                let mut starts = vec![];
                let result = input
                    .as_bytes()
                    .chunks(width)
                    .try_for_each(|piece| {
                        scan.feed(piece, |_, span, _, _| {
                            starts.push(span);
                            Ok(())
                        })
                    })
                    .and_then(|_| scan.finish());
                assert_eq!(result.is_ok(), valid, "width={width} {input}");
                if valid {
                    let mut baseline = Stream::default();
                    let mut spans = vec![];
                    baseline
                        .feed(input.as_bytes(), |_, span, _, _| {
                            spans.push(span);
                            Ok(())
                        })
                        .unwrap();
                    assert_eq!(starts, spans);
                }
            }
        }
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

#[cfg(test)]
#[test]
fn editor_lines_track_nested_values_and_split_rows() {
    for chunk in [1, 9, 1024] {
        let mut stream = Stream::scan();
        stream.line_bytes = Some(Vec::new());
        for bytes in br#"[{"a":1},{"a":2},{"a":[]},{"a":[1,2]},null,[],[{}]]"#.chunks(chunk) {
            stream.feed(bytes, |_, _, _, _| Ok(())).unwrap();
        }
        stream.finish().unwrap();
        assert_eq!(stream.uniform_lines(), 0);
        assert_eq!(stream.line_bytes.unwrap(), [3, 3, 3, 6, 1, 1, 3]);
    }
}

#[cfg(test)]
#[test]
fn editor_line_dictionary_crosses_byte_boundary() {
    let mut stream = Stream::scan();
    stream.line_bytes = Some(Vec::new());
    stream
        .feed(b"[1,1,1,1,1,1,1,1,[1],1,[2]]", |_, _, _, _| Ok(()))
        .unwrap();
    assert_eq!(stream.line_pair.to_le_bytes(), [1, 3]);
    assert_eq!(stream.line_bytes.unwrap(), [0, 5]);
}
