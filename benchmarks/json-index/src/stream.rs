//! Incremental JSON validation and root-member framing. Run a fresh Stream on
//! each pass and check finish() before committing any work from the callbacks.
use serde_json::value::RawValue;
use std::collections::HashSet;

const MAX_BYTES: usize = 8 << 20;
const MAX_KEY_BYTES: usize = 8 << 20;
const MAX_ROOT_KEYS: usize = 500_000;
const MAX_DEPTH: usize = 128; // includes the root container
const MAX_NODES: usize = 65_536; // values per member, including its outer value

#[derive(Default, Clone, Copy)]
enum State {
    #[default]
    Root,
    First,
    Next,
    Colon,
    Value,
    Text {
        start: usize,
        key: bool,
    },
    Atom(usize),
    Separator,
    Done,
    Failed,
}

// Only open objects retain keys. Root keys have independent byte and count
// limits because they survive across members, unlike nested keys.
enum Frame {
    Array,
    Object(HashSet<String>),
}

#[derive(Default)]
pub struct Stream {
    state: State,
    stack: Vec<Frame>,
    object: bool,
    key: Option<String>,
    key_bytes: usize,
    raw: Vec<u8>,
    escape: bool,
    nodes: usize,
    offset: u64,
    start: u64,
    count: usize,
}

fn space(b: u8) -> bool {
    matches!(b, b' ' | b'\n' | b'\r' | b'\t')
}

impl Stream {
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
        F: FnMut(Option<&str>, u64, &str) -> Result<(), String>,
    {
        for &b in bytes {
            if let Err(error) = self.step(b, &mut emit) {
                self.state = State::Failed;
                return Err(format!("byte {}: {error}", self.offset));
            }
            self.offset += 1;
        }
        Ok(())
    }

    fn push(&mut self, b: u8) -> Result<(), String> {
        if self.raw.len() == MAX_BYTES {
            return Err("JSON value or key exceeds 8 MiB".into());
        }
        self.raw.push(b);
        Ok(())
    }

    fn open(&mut self, b: u8) -> Result<(), String> {
        if self.stack.len() == MAX_DEPTH {
            return Err("JSON too deep".into());
        }
        self.stack.push(match b {
            b'[' => Frame::Array,
            b'{' => Frame::Object(HashSet::new()),
            _ => return Err("expected JSON array or object".into()),
        });
        self.state = State::First;
        Ok(())
    }

    fn read_key(&mut self, start: usize) -> Result<(), String> {
        let key =
            serde_json::from_slice::<String>(&self.raw[start..]).map_err(|e| e.to_string())?;
        let root = self.stack.len() == 1;
        if !root
            && matches!(
                key.as_str(),
                "$serde_json::private::Number" | "$serde_json::private::RawValue"
            )
        {
            return Err("ambiguous reserved field".into());
        }
        let Some(Frame::Object(keys)) = self.stack.last_mut() else {
            return Err("unexpected object key".into());
        };
        if root {
            self.key_bytes += key.len();
            if self.key_bytes > MAX_KEY_BYTES || keys.len() >= MAX_ROOT_KEYS {
                return Err("root key budget exceeded".into());
            }
            // Transfer ownership to the root set after the callback.
            if keys.contains(&key) {
                return Err("duplicate root key".into());
            }
            self.key = Some(key);
            self.raw.clear();
        } else if !keys.insert(key) {
            return Err("duplicate nested key".into());
        }
        self.state = State::Colon;
        Ok(())
    }

    fn complete<F>(&mut self, emit: &mut F) -> Result<(), String>
    where
        F: FnMut(Option<&str>, u64, &str) -> Result<(), String>,
    {
        if self.stack.len() == 1 {
            let value = std::str::from_utf8(&self.raw).map_err(|e| e.to_string())?;
            emit(self.key.as_deref(), self.start, value)?;
            if let Some(Frame::Object(keys)) = self.stack.last_mut() {
                keys.insert(self.key.take().expect("object member key"));
            }
            self.count += 1;
            self.raw.clear();
            self.nodes = 0;
        }
        self.state = State::Separator;
        Ok(())
    }

    fn step<F>(&mut self, b: u8, emit: &mut F) -> Result<(), String>
    where
        F: FnMut(Option<&str>, u64, &str) -> Result<(), String>,
    {
        use State::*;
        match self.state {
            Text { start, key } => {
                self.push(b)?;
                if self.escape {
                    self.escape = false;
                } else if b == b'\\' {
                    self.escape = true;
                } else if b == b'"' {
                    if key {
                        return self.read_key(start);
                    }
                    // RawValue alone would accept unpaired Unicode surrogates.
                    let token = &self.raw[start..];
                    if token.contains(&b'\\') {
                        serde_json::from_slice::<String>(token).map_err(|e| e.to_string())?;
                    } else if token.iter().any(|&c| c < 32) {
                        return Err("control character in string".into());
                    }
                    return self.complete(emit);
                }
                return Ok(());
            }
            Atom(start) => {
                if !space(b) && !matches!(b, b',' | b']' | b'}') {
                    return self.push(b);
                }
                serde_json::from_slice::<&RawValue>(&self.raw[start..])
                    .map_err(|e| e.to_string())?;
                self.complete(emit)?;
                // Reuse the delimiter below, including it only inside a member.
            }
            Failed => return Err("failed JSON stream".into()),
            _ => {}
        }
        let nested = self.stack.len() > 1;
        let start = self.raw.len();
        if nested {
            self.push(b)?;
        }
        if space(b) {
            return Ok(());
        }
        match self.state {
            Root => {
                self.object = b == b'{';
                return self.open(b);
            }
            First | Separator if matches!(b, b'}' | b']') => {
                match (self.stack.pop(), b) {
                    (Some(Frame::Object(_)), b'}') | (Some(Frame::Array), b']') => {}
                    _ => return Err("mismatched delimiter".into()),
                }
                if self.stack.is_empty() {
                    self.state = Done;
                    return Ok(());
                }
                return self.complete(emit);
            }
            First | Next => {
                if matches!(self.stack.last(), Some(Frame::Object(_))) {
                    if b != b'"' {
                        return Err("expected object key".into());
                    }
                    if !nested {
                        self.push(b)?;
                    }
                    self.state = Text { start, key: true };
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
        if !nested {
            self.start = self.offset;
            self.push(b)?;
        }
        self.nodes += 1;
        if self.nodes > MAX_NODES {
            return Err("too many nodes in JSON member".into());
        }
        self.state = match b {
            b'{' | b'[' => return self.open(b),
            b'"' => Text { start, key: false },
            b'n' | b't' | b'f' | b'-' | b'0'..=b'9' => Atom(start),
            _ => return Err("expected JSON value".into()),
        };
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(bytes: &[u8]) -> Result<usize, String> {
        let mut stream = Stream::default();
        for chunk in bytes.chunks(257) {
            stream.feed(chunk, |_, _, _| Ok(()))?;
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
                s.feed(chunk, |key, offset, value| {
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
            s.feed(chunk, |key, offset, value| {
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
        let error = s.feed(b"[1,2]", |_, _, _| Err("stop".into())).unwrap_err();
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
        s.feed(br#"{"a":0,"#, |_, _, _| Ok(())).unwrap();
        assert!(s.feed(br#""b":0}"#, |_, _, _| Ok(())).is_err());
    }
}
