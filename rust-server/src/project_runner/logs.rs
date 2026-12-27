use super::idea::Config;
use regex::Regex;
use std::{
    borrow::Cow,
    sync::{Arc, LazyLock},
};
use tokio::io::{AsyncRead, AsyncReadExt};
use zeroize::{Zeroize, Zeroizing};

const MASK: &str = "[已脱敏]";

static ANSI: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)").unwrap()
});
const KEYS: &str = concat!(
    r"pin|password|passwd|pwd|pass|secret|credential|token|auth|cookie|session[-_.]?id|key|",
    r"account|user|login|url|uri|host|address|endpoint|server[-_.]?addr|dsn|jooq[_\.]|",
    r"(?:^|[-_.])ip\b|密码|令牌|密钥|账号|用户名",
);
static SENSITIVE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!("(?i)jooq|nacos|redis|internal|private|{KEYS}")).unwrap());
static FIELD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r#"(?ix)
        (?:{KEYS})[\w.-]*["']?\s*(?:[:=：]|\.+\s+)
        |(?:bearer|basic|for\s+user|--(?:{KEYS}))\s+
        |jdbc:|[a-z][a-z0-9+.-]*://
        |\b(?:10\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+
        |\beyJ[\w-]+\.[\w-]+\."#
    ))
    .unwrap()
});

#[derive(Clone, Copy, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Mode {
    Raw,
    Sensitive,
    // Older clients and non-UI consumers do not opt into raw logs.
    #[default]
    Strict,
}

#[derive(Clone)]
pub(super) struct LogText {
    raw: Zeroizing<String>,
    sensitive: Option<Zeroizing<String>>,
    strict: Option<Zeroizing<String>>,
}
impl From<String> for LogText {
    fn from(text: String) -> Self {
        Self {
            raw: Zeroizing::new(text),
            sensitive: None,
            strict: None,
        }
    }
}
impl LogText {
    pub(super) fn get(&self, mode: Mode) -> &str {
        match mode {
            Mode::Raw => &self.raw,
            Mode::Sensitive => self.sensitive.as_ref().unwrap_or(&self.raw),
            Mode::Strict => self
                .strict
                .as_ref()
                .or(self.sensitive.as_ref())
                .unwrap_or(&self.raw),
        }
    }
    pub(super) fn bytes(&self) -> usize {
        self.raw.len()
            + self
                .sensitive
                .iter()
                .chain(&self.strict)
                .map(|s| s.len())
                .sum::<usize>()
    }
}

// Only credential fields supply literal secrets. A Redis DB index, a profile
// name and a port must not turn every matching SQL value into a secret.
const CREDENTIAL: &str = r"password|passwd|pwd|secret|credentials?|token|authorization|cookie|session[-_.]?id|(?:api|access|private|secret|signing)[-_.]?key(?:[-_.]?secret)?|密码|令牌|密钥";
static SECRET_NAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?i)(?:{CREDENTIAL}|(?:^|[-_.])(?:pin|pass|auth|key))$"
    ))
    .unwrap()
});
static SECRET_FIELD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
    r#"(?i)(?:{CREDENTIAL}|\b(?:pin|pass|auth)|[_-](?:pin|pass|auth))["']?\s*(?:[:=：]|\.+\s+)\s*|--[\w.-]*(?:{CREDENTIAL})\s+|\b(?:bearer|basic)\s+"#
)).unwrap()
});
static INLINE_SECRET: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"\beyJ[\w-]+\.[\w-]+\.[\w-]*|://[^/\s@]+@"#).unwrap());
static VALUE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r#"(?i)^(?:(?:bearer|basic)\s+)?(?:"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^\s,;&}\]]+)"#
).unwrap()
});

#[derive(Default)]
struct Views {
    sensitive: StreamState,
    strict: StreamState,
}

impl Redactor {
    fn render(&self, line: &str, state: &mut Views) -> LogText {
        let mut text = LogText::from(clean(line));
        let masked = self.credentials(&text.raw, &mut state.sensitive);
        if masked != *text.raw {
            text.sensitive = Some(Zeroizing::new(masked));
        }
        let safe = text.get(Mode::Sensitive);
        let strict = self.redact_clean(safe, &mut state.strict);
        if strict != safe {
            text.strict = Some(Zeroizing::new(strict));
        }
        text
    }

    fn credentials(&self, line: &str, state: &mut StreamState) -> String {
        if state.hide_line(line) {
            return MASK.into();
        }
        let mut spans = Vec::new();
        let mut cursor = 0;
        while let Some(key) = SECRET_FIELD.find_at(line, cursor) {
            let rest = &line[key.end()..];
            state.observe(rest.trim(), key.as_str().trim_end());
            if state.continuation {
                spans.push((key.end(), line.len()));
                break;
            }
            let lower = key.as_str().to_ascii_lowercase();
            if lower.contains("cookie")
                || rest.starts_with(['{', '['])
                || (lower.contains("authorization")
                    && !rest.to_ascii_lowercase().starts_with("bearer ")
                    && !rest.to_ascii_lowercase().starts_with("basic "))
            {
                spans.push((key.end(), line.len()));
                break;
            }
            cursor = key.end();
            if let Some(value) = VALUE.find(rest) {
                cursor += value.end();
                spans.push((key.end(), cursor));
            }
        }
        for m in INLINE_SECRET.find_iter(line) {
            if m.as_str().starts_with("://") {
                spans.push((m.start() + 3, m.end() - 1));
            } else {
                spans.push((m.start(), m.end()));
            }
        }
        for value in self.secrets.iter() {
            for (pos, _) in line.match_indices(value) {
                let end = pos + value.len();
                if value.len() >= 4
                    || (!line[..pos].ends_with(char::is_alphanumeric)
                        && !line[end..].starts_with(char::is_alphanumeric))
                {
                    spans.push((pos, end));
                }
            }
        }
        if spans.is_empty() {
            return line.to_owned();
        }
        spans.sort_unstable();
        let mut out = String::new();
        let mut last = 0;
        for (start, end) in spans {
            if start >= last {
                out.push_str(&line[last..start]);
                out.push_str(MASK);
            }
            last = last.max(end);
        }
        out.push_str(&line[last..]);
        out
    }
}

fn clean(raw: &str) -> String {
    ANSI.replace_all(raw, "")
        .chars()
        .filter(|c| !c.is_control() || *c == '\t')
        .collect()
}

#[derive(Default)]
pub(super) struct Redactor {
    values: Zeroizing<Vec<String>>,
    secrets: Zeroizing<Vec<String>>,
}

impl Redactor {
    pub(super) fn new(config: &Config) -> Self {
        let mut result = Self::default();
        for (key, value) in config.build_env.iter().chain(&config.run_env) {
            result.add(key, value);
        }
        let mut previous = "";
        for arg in config.vm_options.iter().chain(&config.args) {
            if let Some((key, value)) = arg.split_once('=') {
                result.add(key, value);
            }
            if previous.starts_with('-') && !previous.contains('=') && SENSITIVE.is_match(previous)
            {
                result.add(previous, arg);
            }
            previous = arg;
        }
        result.values.sort_unstable();
        result.values.dedup();
        result.secrets.sort_unstable();
        result.secrets.dedup();
        result
    }

    fn add(&mut self, key: &str, value: &str) {
        // Match individual lines when a child prints a multi-line configuration value.
        for part in value.split(['\n', '\r']) {
            let value = clean(part.trim().trim_matches(['"', '\'']));
            if !value.is_empty()
                && (SENSITIVE.is_match(key)
                    || value.len() >= 4
                    || !value.chars().all(|c| c.is_ascii_digit()))
            {
                if SECRET_NAME.is_match(key) {
                    self.secrets.push(value.clone());
                }
                self.values.push(value);
            }
        }
    }

    pub(super) fn debug_value(&self, name: &str, text: &str) -> String {
        if SENSITIVE.is_match(name) && !name.eq_ignore_ascii_case("userId") {
            return MASK.into();
        }
        self.redact_clean(&Zeroizing::new(clean(text)), &mut StreamState::default())
    }
    fn redact_clean(&self, text: &str, state: &mut StreamState) -> String {
        if state.hide_line(text) {
            return MASK.into();
        }
        // Discard the entire suffix after a sensitive field. Quoting, spaces and
        // nested connection strings make guessing where a secret ends unsafe.
        let mut end = text.len();
        if let Some(field) = FIELD.find(text) {
            end = field.start();
            let tail = text[field.end()..].trim();
            state.observe(tail, field.as_str().trim_end());
        }
        for value in self.values.iter() {
            let short = value.len() < 4;
            for (pos, _) in text.match_indices(value.as_str()) {
                if pos >= end {
                    break;
                }
                if !short
                    || (!text[..pos].ends_with(char::is_alphanumeric)
                        && !text[pos + value.len()..].starts_with(char::is_alphanumeric))
                {
                    end = pos;
                    break;
                }
            }
        }
        if end == text.len() {
            text.to_string()
        } else {
            format!("{}{MASK}", &text[..end])
        }
    }
}

#[derive(Default)]
struct StreamState {
    pem: bool,
    continuation: bool,
    next_value: bool,
}

impl StreamState {
    fn hide_line(&mut self, text: &str) -> bool {
        if self.pem || text.contains("-----BEGIN ") {
            self.pem = !text.contains("-----END ");
            return true;
        }
        if self.continuation {
            if text.trim().is_empty() {
                return true;
            }
            if text.starts_with(char::is_whitespace) {
                self.next_value = false;
                return true;
            }
            self.continuation = false;
            if self.next_value {
                return true;
            }
        }

        false
    }
    fn observe(&mut self, tail: &str, key: &str) {
        self.next_value = tail.is_empty() && key.ends_with([':', '=', '：']);
        self.continuation =
            self.next_value || matches!(tail, "|" | ">" | "|-" | ">-" | "|+" | ">+");
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Encoding {
    #[default]
    Auto,
    #[serde(rename = "utf-8")]
    Utf8,
    Gbk,
    Gb18030,
}

impl Encoding {
    pub(super) fn is_auto(&self) -> bool {
        *self == Self::Auto
    }

    // Decode complete lines so that multibyte characters can span pipe reads.
    // A Maven plugin can use a different charset from Maven itself.
    fn decode(self, line: &[u8]) -> Cow<'_, str> {
        let codec = match self {
            Self::Auto if cfg!(windows) => match std::str::from_utf8(line) {
                Ok(text) => return Cow::Borrowed(text),
                Err(_) => encoding_rs::GB18030,
            },
            Self::Auto | Self::Utf8 => return String::from_utf8_lossy(line),
            Self::Gbk => encoding_rs::GBK,
            Self::Gb18030 => encoding_rs::GB18030,
        };
        codec.decode_without_bom_handling(line).0
    }
}

const MAX_LINE: usize = 1024 * 1024;
const OMITTED: &str = "[单行日志超过 1 MiB，已省略]";

pub(super) async fn drain_batches<R: AsyncRead + Unpin>(
    mut reader: R,
    encoding: Encoding,
    redactor: Arc<Redactor>,
    emit: impl Fn(Vec<LogText>) + Send,
) {
    let mut state = Views::default();
    let mut chunk = Zeroizing::new([0u8; 4096]);
    let mut line = Zeroizing::new(Vec::with_capacity(chunk.len()));
    let mut oversized = false;
    loop {
        let count = match reader.read(&mut chunk[..]).await {
            Ok(n) => n,
            Err(_) => {
                emit(vec!["[日志读取失败]".to_owned().into()]);
                return;
            }
        };
        if count == 0 {
            if oversized {
                emit(vec![OMITTED.to_owned().into()]);
            } else if !line.is_empty() {
                emit(vec![redactor.render(&encoding.decode(&line), &mut state)]);
            }
            return;
        }
        let mut batch = Vec::new();
        for part in chunk[..count].split_inclusive(|b| *b == b'\n') {
            let data = part.strip_suffix(b"\n").unwrap_or(part);
            line.extend_from_slice(data);
            if oversized || line.len() > MAX_LINE {
                // Never emit fragments of a credential. Keep a short overlap
                // to detect a PEM header split across reads of the omitted line.
                for (i, _) in line.iter().enumerate().filter(|(_, b)| **b == b'-') {
                    if line[i..].starts_with(b"-----BEGIN ") {
                        state.sensitive.pem = true;
                    }
                    if line[i..].starts_with(b"-----END ") {
                        state.sensitive.pem = false;
                    }
                }
                oversized = true;
                let len = line.len();
                if len > 10 {
                    line.copy_within(len - 10.., 0);
                    line[10..].zeroize();
                    line.truncate(10);
                }
            }
            if data.len() != part.len() {
                if oversized {
                    state.sensitive.continuation = true;
                    state.sensitive.next_value = true;
                    batch.push(OMITTED.to_owned().into());
                } else {
                    batch.push(redactor.render(&encoding.decode(&line), &mut state));
                }
                oversized = false;
                line.as_mut_slice().zeroize();
                line.clear();
                if line.capacity() > MAX_LINE {
                    line.shrink_to(chunk.len());
                }
                if batch.len() == 64 {
                    emit(std::mem::take(&mut batch));
                }
            }
        }
        // Flush every read, even when a quiet process prints only one line.
        if !batch.is_empty() {
            emit(batch);
        }
        tokio::task::yield_now().await;
    }
}

#[cfg(test)]
pub(super) async fn drain<R: AsyncRead + Unpin>(
    reader: R,
    encoding: Encoding,
    redactor: Arc<Redactor>,
    emit: impl Fn(LogText) + Send,
) {
    drain_batches(reader, encoding, redactor, move |batch| {
        batch.into_iter().for_each(&emit)
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    async fn collect(redactor: Redactor, input: &str) -> Vec<String> {
        let out = Mutex::new(Vec::new());
        drain(input.as_bytes(), Encoding::Auto, Arc::new(redactor), |s| {
            out.lock().unwrap().push(s.get(Mode::Strict).to_owned())
        })
        .await;
        out.into_inner().unwrap()
    }

    #[tokio::test]
    async fn omitted_pem_end_restores_the_masked_view() {
        let input = format!(
            "-----BEGIN KEY-----\n{}-----END KEY-----\nnext\nordinary\n",
            "x".repeat(MAX_LINE + 1)
        );
        let lines = collect(Redactor::default(), &input).await;
        assert_eq!(lines[1], OMITTED);
        assert_eq!(lines[3], "ordinary");
    }

    #[tokio::test]
    async fn batches_preserve_order_and_omit_unbounded_lines() {
        let data = format!(
            "{}{}\npassword=sample\n{}",
            "line\n".repeat(130),
            "x".repeat(MAX_LINE + 1),
            "y".repeat(MAX_LINE + 1)
        );
        let lines = Mutex::new(Vec::new());
        drain_batches(
            data.as_bytes(),
            Encoding::Utf8,
            Arc::new(Redactor::default()),
            |batch| {
                assert!(batch.len() <= 64);
                lines.lock().unwrap().extend(batch);
            },
        )
        .await;
        let lines = lines.into_inner().unwrap();
        assert_eq!(lines.len(), 133);
        assert_eq!(lines[130].get(Mode::Raw), OMITTED);
        assert!(!lines[131].get(Mode::Strict).contains("sample"));
        assert_eq!(lines[132].get(Mode::Raw), OMITTED);
    }

    #[tokio::test]
    async fn decodes_split_gbk_before_redacting_and_handles_eof() {
        let prefix = ".".repeat(4095);
        let input = format!("{prefix}中文\r\n密码=保密内容");
        let (bytes, _, errors) = encoding_rs::GBK.encode(&input);
        assert!(!errors);
        let out = Mutex::new(Vec::new());
        drain(
            &bytes[..],
            Encoding::Gbk,
            Arc::new(Redactor::default()),
            |s| out.lock().unwrap().push(s),
        )
        .await;
        let lines = out.into_inner().unwrap();
        assert_eq!(lines[0].get(Mode::Raw), format!("{prefix}中文"));
        assert_eq!(lines[1].get(Mode::Raw), "密码=保密内容");
        assert!(!lines[1].get(Mode::Strict).contains("保密内容"));
    }

    #[test]
    fn auto_prefers_utf8_and_falls_back_on_windows() {
        assert_eq!(Encoding::Auto.decode("中文".as_bytes()), "中文");
        let bytes = b"\xd6\xd0\xce\xc4";
        assert!(Encoding::Utf8.decode(bytes).contains('\u{fffd}'));
        if cfg!(windows) {
            assert_eq!(Encoding::Auto.decode(bytes), "中文");
        } else {
            assert_eq!(Encoding::Auto.decode(bytes), Encoding::Utf8.decode(bytes));
        }
        let (bytes, _, errors) = encoding_rs::GB18030.encode("中文😀");
        assert!(!errors);
        assert_eq!(Encoding::Gb18030.decode(&bytes), "中文😀");
    }

    #[tokio::test]
    async fn preserves_long_lines_across_chunks_and_at_eof() {
        let huge = "长".repeat(32768);
        let data = format!("leak{huge}tail\n正常\r\n{huge}leak");
        assert_eq!(
            collect(Redactor::default(), &data).await,
            [
                format!("leak{huge}tail"),
                "正常".to_owned(),
                format!("{huge}leak")
            ]
        );
    }

    #[tokio::test]
    async fn protects_known_secrets_across_reads_and_ansi_codes() {
        let mut redactor = Redactor::default();
        redactor.add("DB_USER", "bob");
        redactor.add("DB_PASSWORD", "abc123\nsecond part");
        redactor.add("THREADS", "1");
        let prefix = ".".repeat(4094);
        let data = format!(
            "{prefix}abc\x1b[31m123\nsecond part\nhello bob\n\x1b[32mStarted in 1 second\x1b[0m"
        );
        assert_eq!(
            collect(redactor, &data).await,
            [
                format!("{prefix}{MASK}"),
                MASK.into(),
                format!("hello {MASK}"),
                "Started in 1 second".into()
            ]
        );
    }

    #[tokio::test]
    async fn short_values_and_maven_progress() {
        let mut r = Redactor::default();
        r.add("PIN", "123456");
        r.add("custom", "xy12");
        let progress = "[INFO] --- jooq-codegen-maven:3.14:generate (generate-as) ---";
        let lines = collect(r, &format!("123456\ncustom=xy12\n{progress}")).await;
        assert_eq!(lines[0], MASK);
        assert!(!lines[1].contains("xy12"));
        assert_eq!(lines[2], progress);
    }

    #[tokio::test]
    async fn masks_unconfigured_credentials_and_private_network_data() {
        let data = "ERROR jdbc:mysql://hidden/db\n-Djooq.codegen.jdbc.password=hidden space\n{\"accessToken\":\"hidden\"}\nAuthorization: Bearer hidden\nAccess denied for user 'hidden'\n10.1.2.3\n-----BEGIN PRIVATE KEY-----\nhidden\n-----END PRIVATE KEY-----\nsecret: |\n  hidden\nCaused by: Connection refused";
        let lines = collect(Redactor::default(), data).await;
        assert!(lines[..11]
            .iter()
            .all(|s| s.ends_with(MASK) && !s.contains("hidden")));
        assert_eq!(lines[11], "Caused by: Connection refused");
    }
}

#[cfg(test)]
mod mode_tests {
    use super::*;

    #[test]
    fn raw_sensitive_and_strict_are_independent() {
        let mut r = Redactor::default();
        r.add("REDIS_DB_DATABASE", "0");
        r.add("REDIS_DB_PORT", "6379");
        r.add("NACOS_ENABLE", "true");
        r.add("API_TOKEN", "private-example");
        let raw="com.alibaba.nacos.service:12 Total: 0 dev true port=6379 http://localhost:8091 password=demo private-example done";
        let line = r.render(raw, &mut Views::default());
        assert_eq!(line.get(Mode::Raw), raw);
        assert_eq!(line.get(Mode::Sensitive),"com.alibaba.nacos.service:12 Total: 0 dev true port=6379 http://localhost:8091 password=[已脱敏] [已脱敏] done");
        assert!(!line.get(Mode::Strict).contains("localhost"));
        assert!(!line.get(Mode::Strict).contains("private-example"));
        assert_eq!(line.get(Mode::Raw), raw);
    }
    #[test]
    fn preserves_context_and_protects_multiline_credentials() {
        let r = Redactor::default();
        let mut state = Views::default();
        for (line, expected) in [
            (
                r#"{"password":"two words","count":0}"#,
                r#"{"password":[已脱敏],"count":0}"#,
            ),
            (
                "Authorization: Bearer abc.123 ok",
                "Authorization: [已脱敏] ok",
            ),
            (
                "https://u:abc@localhost:8091/test?token=foo&x=1",
                "https://[已脱敏]@localhost:8091/test?token=[已脱敏]&x=1",
            ),
            ("secret: |", "secret: [已脱敏]"),
            ("  abc", "[已脱敏]"),
            ("Total: 0", "Total: 0"),
            ("-----BEGIN PRIVATE KEY-----", "[已脱敏]"),
            ("example", "[已脱敏]"),
            ("-----END PRIVATE KEY-----", "[已脱敏]"),
            ("done", "done"),
        ] {
            let v = r.render(line, &mut state);
            assert_eq!(v.get(Mode::Sensitive), expected);
            assert_eq!(v.get(Mode::Raw), line);
        }
    }
}
