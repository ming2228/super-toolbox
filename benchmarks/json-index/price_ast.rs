// Shared by the native and WASM benchmarks. Only the generated rows are
// guaranteed to have a numeric price. None leaves evaluation to the engine.
enum Access<'a> {
    Dot(&'a str),
    Index(&'a str),
    Arrow(&'a str),
}

struct ReturnGreater<'a> {
    receiver: &'a str,
    field: Access<'a>,
    literal: &'a str,
}

fn space(s: &str) -> &str {
    s.trim_start_matches([' ', '\t'])
}

fn parse(source: &str) -> Option<ReturnGreater<'_>> {
    // Keep the expression on one line: JS can terminate a return at a newline.
    let rest = source
        .trim_matches([' ', '\t', '\r', '\n'])
        .strip_prefix("return")?;
    let expr = space(rest);
    if rest == expr {
        return None;
    }
    let end = expr.find(['.', '[', '-'])?;
    let receiver = &expr[..end];
    let tail = &expr[end..];
    let (field, rhs) = if let Some(index) = tail.strip_prefix('[') {
        let (key, rest) = index.split_once(']')?;
        let key = key.trim_matches([' ', '\t']);
        let name = key.strip_prefix('"')?.strip_suffix('"')?;
        (Access::Index(name), space(rest).strip_prefix('>')?)
    } else {
        let (is_arrow, tail) = match tail.strip_prefix("->") {
            Some(rest) => (true, rest),
            None => (false, tail.strip_prefix('.')?),
        };
        let (name, rhs) = tail.split_once('>')?;
        let name = name.trim_matches([' ', '\t']);
        let field = if is_arrow {
            Access::Arrow(name)
        } else {
            Access::Dot(name)
        };
        (field, rhs)
    };
    Some(ReturnGreater {
        receiver,
        field,
        literal: space(rhs),
    })
}

pub fn lower(lang: &str, source: &str) -> Option<f64> {
    let ast = parse(source)?;
    // In Ruby a space before '[' can start a method argument.
    let receiver = if lang == "ruby" {
        ast.receiver
    } else {
        ast.receiver.trim_end_matches([' ', '\t'])
    };
    let literal = match (lang, receiver, ast.field) {
        ("javascript" | "typescript", "item", Access::Dot("price"))
        | ("php", "$item", Access::Arrow("price")) => {
            ast.literal.strip_suffix(';')?.trim_end_matches([' ', '\t'])
        }
        ("lua", "item", Access::Dot("price"))
        | ("python" | "ruby", "item", Access::Index("price")) => ast.literal,
        _ => return None,
    };
    // Avoid octal interpretation, signs, suffixes and precision loss.
    if (literal.len() > 1 && literal.starts_with('0'))
        || !literal.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    literal.parse::<u32>().ok().map(f64::from)
}

#[cfg(test)]
mod tests {
    use super::lower;

    #[test]
    fn accepts_benchmark_returns() {
        for (lang, source) in [
            ("javascript", "return item.price > 100;"),
            ("typescript", "return item.price > 100;"),
            ("lua", "return item.price > 100"),
            ("python", "return item[\"price\"] > 100"),
            ("ruby", "return item[\"price\"] > 100"),
            ("php", "return $item->price > 100;"),
        ] {
            assert_eq!(lower(lang, source), Some(100.0));
            assert_eq!(lower(lang, &format!("{source} extra")), None);
        }
        assert_eq!(lower("php", "\treturn  $item -> price>0 ;\r\n"), Some(0.0));
        assert_eq!(lower("python", "return item [ \"price\" ]>42"), Some(42.0));
    }

    #[test]
    fn rejects_ambiguous_or_unrecognized_scripts() {
        for source in [
            "return\nitem.price>1;",
            "returnitem.price>1;",
            "return item.nested.price>1;",
            "return item.cost>1;",
            "return other.price>1;",
            "return item.price>=1;",
            "return item.price>1+2;",
            "return item.price>1; return false;",
            "return item.price>01;",
            "return item.price>-1;",
            "return item.price>+1;",
            "return item.price>1.0;",
            "return item.price>1e2;",
            "return item.price>4294967296;",
            "return item.price>;",
            "return item.price>1; // note",
        ] {
            assert_eq!(lower("javascript", source), None, "{}", source);
        }
        assert_eq!(lower("python", "return item.price>1"), None);
        assert_eq!(lower("ruby", "return item [\"price\"]>1"), None);
        assert_eq!(lower("php", "return item->price>1;"), None);
        assert_eq!(lower("php", "return $item->price;"), None);
        assert_eq!(lower("unknown", "return item.price>1"), None);
    }
}
