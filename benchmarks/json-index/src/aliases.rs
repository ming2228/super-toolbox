//! Expand a straight-line prefix of local bindings before parsing the return.
//! The caller must still check the expanded AST against plain JSON data and
//! fall back to the original source on any unsupported path or operation.
use std::collections::HashMap;

const LIMIT: usize = 4096;
type Bindings<'a> = HashMap<&'a str, (String, u32)>;

fn word(s: &str) -> &str {
    let n = s
        .bytes()
        .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'$'))
        .count();
    &s[..n]
}

fn ident(s: &str) -> bool {
    s.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn local(lang: &str, name: &str) -> bool {
    let id = if lang == "php" {
        let Some(n) = name.strip_prefix('$') else {
            return false;
        };
        n
    } else {
        name
    };
    if !ident(id) || matches!(id, "item" | "index" | "length" | "value" | "key") {
        return false;
    }
    if lang == "php" {
        return !id.starts_with('_') && !matches!(id, "this" | "GLOBALS" | "argc" | "argv");
    }
    if lang == "ruby" && (id.as_bytes()[0].is_ascii_uppercase() || id.starts_with('_')) {
        return false;
    }
    // A keyword must never become an identifier through substitution.
    let reserved = "and as assert async await begin break case catch class const continue debugger def defined default del delete do elif else elseif elsif end ensure enum eval except export extends false False finally for from function global if implements import in instanceof interface is lambda let local module new next nil None nonlocal not null of or package pass private protected public raise redo repeat rescue retry return self static super switch then this throw true True try typeof undef undefined unless until var void when while with yield arguments goto alias __FILE__ __LINE__ __ENCODING__";
    !reserved.split_ascii_whitespace().any(|k| k == id)
}

fn path(lang: &str, rhs: &str, vars: &Bindings<'_>) -> Result<(String, u32), String> {
    let head = word(rhs);
    let mut tail = &rhs[head.len()..];
    let (mut result, used) = if let Some(binding) = vars.get(head) {
        binding.clone()
    } else {
        let id = if lang == "php" {
            head.strip_prefix('$').ok_or("expected PHP variable")?
        } else {
            head
        };
        if !matches!(id, "item" | "value" | "key" | "index" | "length") {
            return Err("unknown path root".into());
        }
        (head.to_owned(), 0)
    };
    while !tail.is_empty() {
        if let Some(rest) = tail.strip_prefix('[') {
            let (k, rest) = rest.split_once(']').ok_or("invalid subscript")?;
            let quoted = k
                .strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
                .or_else(|| k.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')));
            let numeric = k.parse::<u32>().is_ok_and(|i| i.to_string() == k);
            if !numeric && !quoted.is_some_and(ident) {
                return Err("dynamic subscript".into());
            }
            tail = rest;
        } else {
            let op = match lang {
                "javascript" | "typescript" | "lua" => ".",
                "php" => "->",
                _ => return Err("expected static subscript".into()),
            };
            let rest = tail.strip_prefix(op).ok_or("expected static field")?;
            let field = word(rest);
            if !ident(field) || (lang=="lua" && "and break do else elseif end false for function goto if in local nil not or repeat return then true until while".split_ascii_whitespace().any(|k| k==field)) {
                return Err("invalid field".into());
            }
            tail = &rest[field.len()..];
        }
    }
    result.push_str(&rhs[head.len()..]);
    if result.len() > 512 {
        return Err("path too long".into());
    }
    Ok((result, used))
}

fn bind<'a>(lang: &str, stmt: &'a str, vars: &mut Bindings<'a>) -> Result<(), String> {
    let js = matches!(lang, "javascript" | "typescript");
    let stmt = match lang {
        "javascript" | "typescript" => stmt
            .strip_prefix("const ")
            .or_else(|| stmt.strip_prefix("let "))
            .ok_or("expected local declaration")?,
        "lua" => stmt
            .strip_prefix("local ")
            .ok_or("expected local declaration")?,
        _ => stmt,
    };
    let (lhs, rhs) = stmt.split_once('=').ok_or("expected assignment")?;
    let (base, used) = path(lang, rhs.trim_matches([' ', '\t']), vars)?;
    let lhs = lhs.trim_matches([' ', '\t']);
    let mut insert = |id: &'a str, path: String| -> Result<(), String> {
        if vars.len() >= 32 || !local(lang, id) || vars.contains_key(id) {
            return Err("unsafe binding".into());
        }
        vars.insert(id, (path, used | (1u32 << vars.len())));
        Ok(())
    };
    if js && lhs.starts_with('{') {
        let fields = lhs[1..].strip_suffix('}').ok_or("invalid destructuring")?;
        for entry in fields.split(',') {
            let (key, id) = entry.split_once(':').unwrap_or((entry, entry));
            let key = key.trim_matches([' ', '\t']);
            if !ident(key) {
                return Err("expected plain field".into());
            }
            insert(id.trim_matches([' ', '\t']), format!("{base}.{key}"))?;
        }
        Ok(())
    } else {
        insert(lhs, base)
    }
}

fn rewrite(lang: &str, mut s: &str, vars: &Bindings<'_>) -> Result<String, String> {
    let mut out = String::new();
    let mut used = 0u32;
    let mut property = false;
    // A binding used only after a short circuit could have thrown eagerly.
    // Each bit represents one declaration, including transitive dependencies.
    let mut lazy = false;
    while !s.is_empty() {
        let token = word(s);
        if !token.is_empty() {
            if property && lang == "php" && token.starts_with('$') {
                return Err("dynamic property".into());
            }
            if let Some((path, dependencies)) = vars.get(token).filter(|_| !property) {
                out.push_str(path);
                if !lazy {
                    used |= dependencies;
                }
            } else {
                out.push_str(token);
                if !property && matches!(token, "and" | "or") {
                    lazy = true;
                }
            }
            s = &s[token.len()..];
            property = false;
        } else if s.starts_with(['\'', '"']) {
            let quote = s.as_bytes()[0] as char;
            let end = s[1..].find(quote).ok_or("unterminated string")? + 1;
            if s[1..end].contains(['\\', '$', '#']) {
                return Err("escaped or interpolated string".into());
            }
            out.push_str(&s[..=end]);
            s = &s[end + 1..];
            property = false;
        } else if s.starts_with("->") {
            property = true;
            out.push_str("->");
            s = &s[2..];
        } else {
            let c = s.chars().next().unwrap();
            if !c.is_ascii() || matches!(c, '\n' | '\r' | '{' | '}' | '\u{60}' | '\\') {
                return Err("unsupported syntax".into());
            }
            if !matches!(c, ' ' | '\t') {
                property = c == '.';
            }
            if matches!(c, '&' | '|' | '?') {
                lazy = true;
            }
            out.push(c);
            s = &s[1..];
        }
        if out.len() > LIMIT {
            return Err("expanded expression too long".into());
        }
    }
    if used.count_ones() as usize != vars.len() {
        return Err("unused or conditional binding".into());
    }
    Ok(out)
}

pub fn expand(lang: &str, source: &str) -> Result<String, String> {
    if !matches!(
        lang,
        "javascript" | "typescript" | "lua" | "python" | "ruby" | "php"
    ) || source.len() > LIMIT
    {
        return Err("unsupported language or script size".into());
    }
    let mut s = source.trim_matches([' ', '\t', '\r', '\n']);
    let mut vars = Bindings::new();
    while word(s) != "return" {
        let sep = s.find([';', '\n']).ok_or("missing return")?;
        if s.as_bytes()[sep] == b'\n' && lang == "php" {
            return Err("missing semicolon".into());
        }
        let statement = s[..sep].trim_end_matches([' ', '\t', '\r']);
        bind(lang, statement, &mut vars)?;
        let next = &s[sep + 1..];
        if lang == "python" {
            let next = if s.as_bytes()[sep] == b';' {
                next.trim_start_matches([' ', '\t'])
            } else {
                next
            };
            s = next.trim_start_matches(['\r', '\n']);
            if s.starts_with([' ', '\t']) {
                return Err("ambiguous indentation".into());
            }
        } else {
            s = next.trim_start_matches([' ', '\t', '\r', '\n']);
        }
    }
    if vars.is_empty() {
        return Ok(source.to_owned());
    }
    rewrite(lang, s, &vars)
}

#[cfg(test)]
mod tests {
    use super::expand;
    #[test]
    fn aliases_and_destructuring() {
        for lang in ["javascript", "typescript"] {
            assert_eq!(
                expand(
                    lang,
                    "const {info: detail, price} = item; let {shop: s} = detail; return price + s;"
                )
                .unwrap(),
                "return item.price + item.info.shop;"
            );
            assert_eq!(
                expand(lang, "let x = value\nconst n = x.name\nreturn n === key;").unwrap(),
                "return value.name === key;"
            );
        }
        for lang in ["python", "ruby"] {
            assert_eq!(
                expand(lang, "x = item['details']\ny = x[0]\nreturn y['price']").unwrap(),
                "return item['details'][0]['price']"
            );
        }
        assert_eq!(
            expand("lua", "local a = item.info; local b = a.shop; return b").unwrap(),
            "return item.info.shop"
        );
        assert_eq!(
            expand("php", "$a = $value->info; $b = $a->shop; return $b;").unwrap(),
            "return $value->info->shop;"
        );
        assert_eq!(
            expand("python", "size = length; i = index; return i < size").unwrap(),
            "return index < length"
        );
    }
    #[test]
    fn preserves_tokens() {
        let direct = "  return item.name === 'hello; world';\n";
        assert_eq!(expand("javascript", direct).unwrap(), direct);
        assert_eq!(
            expand(
                "javascript",
                "const name = item.title; return name === item.name && name.includes('name');"
            )
            .unwrap(),
            "return item.title === item.name && item.title.includes('name');"
        );
        assert_eq!(
            expand("python", "p = item['p']\nreturn p == 'p'").unwrap(),
            "return item['p'] == 'p'"
        );
        assert_eq!(
            expand(
                "javascript",
                "const x = item.a; return x + item . x + item.xx;"
            )
            .unwrap(),
            "return item.a + item . x + item.xx;"
        );
    }
    #[test]
    fn falls_back_on_uncertain_semantics() {
        for (lang, src) in [
            ("javascript", "const p = item.price; return 'p';"),
            ("typescript", "let a = item.a; return item.a;"),
            ("javascript", "let p = item.a; let p = item.b; return p;"),
            ("javascript", "const {a,b} = item; return a;"),
            ("javascript", "const {a = 1} = item; return a;"),
            ("javascript", "const x = item[f()]; return x;"),
            ("javascript", "const x = item.a(); return x;"),
            ("javascript", "const item = item.price; return item;"),
            ("javascript", "const x = item.price; return false && x > 0;"),
            (
                "javascript",
                "const p = item.a; const q = p.b; return p && q;",
            ),
            ("javascript", "const p = item.a; return p &&\nother;"),
            ("lua", "p = item.amount; return p"),
            ("lua", "local p = item.end; return p"),
            ("php", "$x = $item->price; return $item->$x;"),
            ("php", "$x = $item->price\nreturn $x;"),
            ("ruby", "X = item['a']; return X"),
            ("ruby", "x = item ['a']; return x"),
            ("python", "x = item['bad']\nreturn True or x"),
            ("python", "x = item['bad']\n  return x"),
            ("python", "x = item['bad']\ny = item['a']\nreturn y"),
            ("python", "x = item[name]\nreturn x"),
            ("python", "a = b\nb = item\nreturn a"),
            ("python", "a = item['x']\nreturn other_a"),
        ] {
            assert!(expand(lang, src).is_err(), "{lang} {src}");
        }
    }
    #[test]
    fn bounded() {
        let mut src = String::from("let x0 = item;");
        for i in 1..33 {
            src.push_str(&format!("let x{i} = x{};", i - 1));
        }
        src.push_str("return x32;");
        assert!(expand("javascript", &src).is_err());
        assert!(expand("javascript", &" ".repeat(4097)).is_err());
    }
}
