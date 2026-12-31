//! Array expressions on validated JSON slices. Keep original member tokens so
//! moving an object or large integer never materializes it as a JS number.
//! Unknown conversions, language errors and budget overruns replay the row.
use super::{array, field_edits, Expr, D, MAX_BYTES, MAX_ITEMS, SAFE};
use std::{borrow::Cow, collections::HashSet, fmt::Write};

fn items(raw: &str) -> Option<Vec<&str>> {
    // Bound the deserializer's allocation even for millions of tiny numbers.
    // Commas inside strings can conservatively cause a fallback for huge rows.
    if !raw.starts_with('[') {
        return None;
    }
    if raw.len() > MAX_ITEMS * 2
        && raw.bytes().filter(|&b| b == b',').take(MAX_ITEMS).count() == MAX_ITEMS
    {
        return None;
    }
    Some(array(raw)?.into_iter().map(|v| v.get()).collect())
}

fn pack<'a>(values: impl IntoIterator<Item = &'a str>) -> Option<D> {
    let mut out = String::from("[");
    for (i, v) in values.into_iter().enumerate() {
        if i >= MAX_ITEMS || out.len() + v.len() + 2 > MAX_BYTES {
            return None;
        }
        if i > 0 {
            out.push(',')
        }
        out.push_str(v);
    }
    out.push(']');
    Some(D::raw(&out))
}

// For a-b or a.key-b.key compute a single key per element, then use
// stable sort on spans. Arbitrary JS callbacks may observe comparator order.
pub(super) fn js_sort(raw: &str, args: &[Expr], fuel: &mut usize) -> Option<D> {
    let values = items(raw)?;
    *fuel = fuel.checked_sub(values.len())?;
    if args.is_empty() {
        let mut keys = Vec::with_capacity(values.len());
        for v in values {
            let text = decoded(v)?;
            keys.push((text, v));
        }
        keys.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
        return pack(keys.into_iter().map(|(_, v)| v));
    }
    let [Expr::Lambda(names, expr)] = args else {
        return None;
    };
    let [a, b] = names.as_slice() else {
        return None;
    };
    let Expr::Binary(op, x, y) = expr.as_ref() else {
        return None;
    };
    if op != "-" {
        return None;
    }
    fn property(e: &Expr) -> Option<(&str, Option<String>)> {
        match e {
            Expr::Var(k) => Some((k, None)),
            Expr::Get(object, key) => {
                let Expr::Var(k) = object.as_ref() else {
                    return None;
                };
                let field = match key.as_ref() {
                    Expr::Literal(field) => serde_json::from_str(field).ok()?,
                    Expr::Fold(d) => d.string()?,
                    _ => return None,
                };
                Some((k, Some(field)))
            }
            _ => None,
        }
    }
    let (l, key) = property(x)?;
    let (r, other) = property(y)?;
    if key != other || !((l == a && r == b) || (l == b && r == a)) {
        return None;
    }
    let mut keys = Vec::with_capacity(values.len());
    for v in values {
        let n = if let Some(name) = &key {
            let mut num = None;
            field_edits::fields(v, |k, _, token| {
                if k == name {
                    num = Some(D::raw(token).num()?);
                }
                Some(())
            })?;
            num?
        } else {
            D::raw(v).num()?
        };
        keys.push((if l == a { n } else { -n }, v));
    }
    keys.sort_by(|a, b| a.0.total_cmp(&b.0));
    pack(keys.into_iter().map(|(_, v)| v))
}

pub(super) fn js_array(raw: &str, name: &str, args: &[D]) -> Option<D> {
    let values = items(raw)?;
    let len = values.len() as i64;
    let integer = |v: &D| {
        let n = v.num()?;
        (n.fract() == 0.).then_some(n as i64)
    };
    let bound = |n: i64| {
        if n < 0 {
            (n + len).max(0) as usize
        } else {
            n.min(len) as usize
        }
    };
    match (name, args) {
        ("at", [i]) => {
            let i = integer(i)?;
            let i = if i < 0 { len + i } else { i };
            Some(if (0..len).contains(&i) {
                D::raw(values[i as usize])
            } else {
                D::Missing
            })
        }
        ("slice", [] | [_] | [_, _]) => {
            let start = if args.is_empty() {
                0
            } else {
                bound(integer(&args[0])?)
            };
            let end = if args.len() == 2 {
                bound(integer(&args[1])?)
            } else {
                values.len()
            };
            pack(values[start..end.max(start)].iter().copied())
        }
        ("flat", [] | [_]) => {
            let depth = if args.is_empty() {
                1
            } else {
                integer(&args[0])?.max(0)
            };
            if depth > 32 {
                return None;
            }
            let mut current = values;
            for _ in 0..depth {
                let mut next = vec![];
                let mut changed = false;
                for v in current {
                    if v.starts_with('[') {
                        next.extend(items(v)?);
                        changed = true;
                    } else {
                        next.push(v);
                    }
                    if next.len() > MAX_ITEMS {
                        return None;
                    }
                }
                current = next;
                if !changed {
                    break;
                }
            }
            pack(current)
        }
        _ => None,
    }
}

fn decoded(raw: &str) -> Option<Cow<'_, str>> {
    let inner = raw.strip_prefix('"')?.strip_suffix('"')?;
    if inner.contains('\\') {
        Some(Cow::Owned(serde_json::from_str(raw).ok()?))
    } else {
        Some(Cow::Borrowed(inner))
    }
}

#[derive(Eq, PartialEq, Ord, PartialOrd, Hash)]
enum Scalar<'a> {
    Null,
    Bool(bool),
    Int(i128),
    Text(Cow<'a, str>),
}

fn scalar<'a>(lang: &str, raw: &'a str) -> Option<Scalar<'a>> {
    Some(match raw {
        "null" => Scalar::Null,
        "true" | "false" if lang == "python" => Scalar::Int(i128::from(raw == "true")),
        "true" | "false" => Scalar::Bool(raw == "true"),
        _ if raw.starts_with('"') => Scalar::Text(decoded(raw)?),
        _ => Scalar::Int(raw.parse().ok()?),
    })
}

// PHP's array_unique uses string equivalence by default. For example true,
// the integer 1 and "1" share a key, as do null, false and the empty string.
fn display<'a>(lang: &str, raw: &'a str) -> Option<Cow<'a, str>> {
    if raw.starts_with('"') {
        return decoded(raw);
    }
    if lang == "python" {
        return None;
    }
    Some(Cow::Borrowed(match (lang, raw) {
        ("php", "true") => "1",
        ("php", "false" | "null") | ("ruby", "null") => "",
        ("ruby", "true" | "false") => raw,
        ("php", "-0") => return None,
        (_, "-0") => "0",
        ("php", _) => {
            raw.parse::<i32>().ok()?;
            raw
        }
        ("lua", _) => {
            let n = raw.parse::<i64>().ok()?;
            if n.unsigned_abs() > SAFE as u64 {
                return None;
            }
            raw
        }
        _ => {
            raw.parse::<i128>().ok()?;
            raw
        }
    }))
}

fn sum(lang: &str, values: &[&str], args: &[D]) -> Option<D> {
    // Python and Ruby receive JSON fractions as Decimal/BigDecimal.
    // Stay in the integer loop for the common case and promote only once.
    if matches!(lang, "python" | "ruby")
        && (values.iter().any(|s| {
            s.starts_with(|c: char| c.is_ascii_digit() || c == '-') && s.contains(['.', 'E', 'e'])
        }) || matches!(args, [D::Decimal(_)]))
    {
        let mut n = match args {
            [] => D::int(0),
            [start] => start.clone(),
            _ => return None,
        };
        for &value in values {
            n = super::ops::binary(lang, "+", &n, &D::raw(value))?;
        }
        return Some(n);
    }
    let mut total = 0i128;
    let field = match (lang, args) {
        (_, []) => None,
        ("lua", [k]) => Some(k.string()?),
        ("python" | "ruby", [start]) => {
            total = start.json()?.parse().ok()?;
            None
        }
        _ => return None,
    };
    for &raw in values {
        let value = if let Some(key) = &field {
            let mut found = None;
            field_edits::fields(raw, |k, _, v| {
                if k == key {
                    found = Some(v)
                }
                Some(())
            })?;
            found?
        } else {
            raw
        };
        // PHP's WASI interpreter may promote overflowing integers to floats.
        // Lua materializes sufficiently large source numbers as exact objects.
        let n = match (lang, value) {
            ("python" | "php", "true") => 1,
            ("python" | "php", "false") | ("php", "null") => 0,
            ("php", v) if v.starts_with('"') => {
                decoded(v)?.trim_ascii().parse::<i32>().ok()? as i128
            }
            ("php", "-0") => return None,
            ("php", v) => v.parse::<i32>().ok()? as i128,
            _ => value.parse::<i128>().ok()?,
        };
        total = total.checked_add(n)?;
        if lang == "php" {
            i32::try_from(total).ok()?;
        }
        if lang == "lua" && (n.unsigned_abs() > SAFE as u128 || total.unsigned_abs() > SAFE as u128)
        {
            return None;
        }
    }
    Some(D::raw(&total.to_string()))
}

fn ordered(lang: &str, name: &str, values: &[&str]) -> Option<D> {
    let mut keys = Vec::with_capacity(values.len());
    for &raw in values {
        if lang == "php" {
            raw.parse::<i32>().ok()?;
        }
        if lang == "lua" && raw.parse::<i64>().ok()?.unsigned_abs() > SAFE as u64 {
            return None;
        }
        let k = scalar(lang, raw)?;
        if !matches!(k, Scalar::Int(_) | Scalar::Text(_)) {
            return None;
        }
        if let Some((prev, _)) = keys.last() {
            if std::mem::discriminant(prev) != std::mem::discriminant(&k) {
                return None;
            }
        }
        keys.push((k, raw));
    }
    if matches!(name, "min" | "max") {
        let mut iter = keys.into_iter();
        let Some(mut best) = iter.next() else {
            return (lang == "ruby").then(|| D::raw("null"));
        };
        for pair in iter {
            if (name == "max" && pair.0 > best.0) || (name == "min" && pair.0 < best.0) {
                best = pair
            }
        }
        return Some(D::raw(best.1));
    }
    keys.sort_by(|a, b| a.0.cmp(&b.0));
    if name == "__sorted_unique" {
        keys.dedup_by(|a, b| a.0 == b.0)
    }
    pack(keys.into_iter().map(|(_, v)| v))
}

// Primitive JSON values have stable SameValueZero keys. Objects and
// Decimal values require reference identity, which JSON slices cannot retain.
pub(super) fn js_unique(name: &str, raw: &str, fuel: &mut usize) -> Option<D> {
    let values = items(raw)?;
    *fuel = fuel.checked_sub(values.len())?;
    unique("javascript", name, &values)
}

fn unique(lang: &str, name: &str, values: &[&str]) -> Option<D> {
    let mut seen = HashSet::new();
    let mut keep = Vec::new();
    for (i, &s) in values.iter().enumerate() {
        if lang == "javascript" && s == "-0" {
            return None;
        }
        let key = if lang == "php" {
            Scalar::Text(display(lang, s)?)
        } else {
            scalar(lang, s)?
        };
        if seen.insert(key) && name != "@set_size" {
            keep.push((i, s))
        }
    }
    if name == "@set_size" {
        return Some(D::int(seen.len() as i64));
    }
    // PHP retains the original integer keys. A gap changes JSON encoding to
    // an object unless the calling script explicitly reindexed via array_values.
    if name == "array_unique" && keep.last().is_some_and(|(i, _)| i + 1 != keep.len()) {
        let mut out = String::from("{");
        for (i, s) in keep {
            if out.len() + s.len() + 12 > MAX_BYTES {
                return None;
            }
            if out.len() > 1 {
                out.push(',')
            }
            write!(out, "\"{i}\":{s}").ok()?;
        }
        out.push('}');
        return Some(D::raw(&out));
    }
    pack(keep.into_iter().map(|(_, s)| s))
}

fn flatten<'a>(
    values: &[&'a str],
    preserve_empty: bool,
    depth: usize,
    budget: &mut usize,
    out: &mut Vec<&'a str>,
) -> Option<()> {
    if depth > 32 {
        return None;
    }
    for &v in values {
        *budget = budget.checked_sub(1)?;
        if v.starts_with('[') {
            let nested = items(v)?;
            // Ruby join includes a blank segment for a nested empty array.
            if preserve_empty && nested.is_empty() {
                out.push("null")
            } else {
                flatten(&nested, preserve_empty, depth + 1, budget, out)?
            }
        } else {
            out.push(v)
        }
    }
    Some(())
}

fn join(lang: &str, values: &[&str], sep: &str) -> Option<D> {
    let mut out = String::new();
    for (i, &v) in values.iter().enumerate() {
        let text = display(lang, v)?;
        let delimiter = if i == 0 { "" } else { sep };
        if out.len() + text.len() + delimiter.len() > MAX_BYTES {
            return None;
        }
        out.push_str(delimiter);
        out.push_str(&text);
    }
    // Quoting could grow an otherwise small result up to sixfold.
    let mut bytes = 2;
    for b in out.bytes() {
        bytes += match b {
            0..=31 => 6,
            b'\\' | b'"' => 2,
            _ => 1,
        };
        if bytes > MAX_BYTES {
            return None;
        }
    }
    Some(D::text(&out))
}

fn truth(lang: &str, v: &str) -> Option<bool> {
    if matches!(v, "null" | "false") {
        return Some(false);
    }
    if lang == "ruby" || v == "true" {
        return Some(true);
    }
    match v.as_bytes().first()? {
        b'"' => Some(v != "\"\""),
        b'[' | b'{' => Some(!v[1..v.len() - 1].trim().is_empty()),
        _ => Some(v.parse::<i128>().ok()? != 0),
    }
}

pub(super) fn call(lang: &str, name: &str, r: Option<&D>, a: &[D]) -> Option<D> {
    let (subject, args) = match (lang, r, name, a) {
        ("python", Some(sep), "join", [v]) => {
            return join(lang, &items(v.json()?)?, &sep.string()?)
        }
        ("php", None, "implode" | "join", [sep, v]) => {
            return join(lang, &items(v.json()?)?, &sep.string()?)
        }
        ("lua", None, "__len", [v]) if v.json()?.starts_with('"') => {
            return Some(D::int(v.string()?.len() as i64))
        }
        ("ruby", Some(v), _, _) | ("python", Some(v), "count" | "index", _) => (v, a),
        ("python", None, "count" | "index", _) => return None,
        ("python" | "lua" | "php", None, _, [v, rest @ ..]) => (v, rest),
        _ => return None,
    };
    let raw = subject.json()?;
    let values = items(raw)?;
    let n = values.len();
    let iter = || values.iter().copied();
    match (lang, name, args) {
        ("python" | "ruby", "sum", _) | ("lua", "__sum", _) | ("php", "array_sum", _) => {
            sum(lang, &values, args)
        }
        ("python", "len", [])
        | ("ruby", "length" | "size" | "count", [])
        | ("php", "count" | "sizeof", [])
        | ("lua", "__len", []) => Some(D::int(n as i64)),
        ("php" | "lua", "__ir_sort", [])
        | ("php", "min" | "max", [])
        | ("python", "min" | "max" | "sorted" | "__sorted_unique", [])
        | ("ruby", "min" | "max" | "sort", []) => ordered(lang, name, &values),
        ("ruby", "uniq", []) | ("php", "array_unique" | "__unique_values", []) => {
            unique(lang, name, &values)
        }
        ("python", "list", []) | ("php", "array_values", []) => Some(subject.clone()),
        ("python", "any" | "all", []) | ("ruby", "any?" | "all?" | "none?", []) => {
            let all = name.starts_with("all");
            for v in iter() {
                if truth(lang, v)? != all {
                    return Some(D::boolean(!all && name != "none?"));
                }
            }
            Some(D::boolean(all || name == "none?"))
        }
        ("ruby", "empty?", []) => Some(D::boolean(n == 0)),
        ("ruby", "reverse", []) | ("php", "array_reverse", []) => pack(iter().rev()),
        ("ruby", "compact", []) => pack(iter().filter(|&v| v != "null")),
        ("ruby", "first" | "last", []) => Some(D::raw(
            if name == "first" {
                values.first()
            } else {
                values.last()
            }
            .copied()
            .unwrap_or("null"),
        )),
        ("ruby", "first" | "last" | "take" | "drop", [limit]) => {
            let size = limit.json()?.parse::<usize>().ok()?.min(n);
            match name {
                "last" => pack(iter().skip(n - size)),
                "drop" => pack(iter().skip(size)),
                _ => pack(iter().take(size)),
            }
        }
        ("ruby", "join" | "flatten", []) | ("ruby", "join", [_]) => {
            let mut flat = Vec::new();
            let mut budget = MAX_ITEMS;
            flatten(&values, name == "join", 0, &mut budget, &mut flat)?;
            if name == "flatten" {
                pack(flat)
            } else {
                join(
                    lang,
                    &flat,
                    &args
                        .first()
                        .map_or_else(|| Some(String::new()), D::string)?,
                )
            }
        }
        ("python", "count" | "index", [x]) | ("ruby", "include?" | "index" | "count", [x]) => {
            let needle = scalar(lang, x.json()?)?;
            let mut count = 0;
            for (i, s) in iter().enumerate() {
                if scalar(lang, s)? == needle {
                    match name {
                        "index" => return Some(D::int(i as i64)),
                        "include?" => return Some(D::boolean(true)),
                        _ => count += 1,
                    }
                }
            }
            match name {
                "include?" => Some(D::boolean(false)),
                "count" => Some(D::int(count)),
                _ => (lang == "ruby").then(|| D::raw("null")),
            }
        }
        ("php", "implode" | "join", []) => join(lang, &values, ""),
        ("php", "array_is_list", []) => Some(D::boolean(true)),
        ("php", "array_slice", [_] | [_, _]) => {
            let pos = |x: i32| {
                if x < 0 {
                    n.saturating_sub(x.unsigned_abs() as usize)
                } else {
                    n.min(x as usize)
                }
            };
            let start = pos(args[0].json()?.parse().ok()?);
            let end = match args.get(1) {
                None => n,
                Some(len) => {
                    let k = len.json()?.parse::<i32>().ok()?;
                    if k < 0 {
                        pos(k)
                    } else {
                        n.min(start + k as usize)
                    }
                }
            };
            pack(iter().take(end).skip(start))
        }
        ("lua", "table.concat", _) if args.len() <= 3 => {
            let sep = args
                .first()
                .map_or_else(|| Some(String::new()), D::string)?;
            let i = args
                .get(1)
                .map_or(Some(1), |x| x.json()?.parse::<usize>().ok())?;
            let j = args
                .get(2)
                .map_or(Some(n), |x| x.json()?.parse::<usize>().ok())?;
            if i > j {
                return Some(D::text(""));
            }
            join(lang, values.get(i.checked_sub(1)?..j)?, &sep)
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn execute(lang: &str, name: &str, input: &[&str]) -> Option<String> {
        let args: Vec<_> = input.iter().map(|s| D::raw(s)).collect();
        let result =
            if lang == "ruby" || lang == "python" && matches!(name, "count" | "index" | "join") {
                call(lang, name, Some(&args[0]), &args[1..])
            } else {
                call(lang, name, None, &args)
            }?;
        Some(result.json()?.to_owned())
    }
    fn check(lang: &str, name: &str, input: &[&str], expected: &str) {
        assert_eq!(
            execute(lang, name, input).as_deref(),
            Some(expected),
            "{lang} {name}: {input:?}"
        );
    }

    #[test]
    fn python_sorts_exact_integers_and_handles_empty_inputs() {
        check(
            "python",
            "sum",
            &["[true,2,33333333333333333333]", "4"],
            "33333333333333333340",
        );
        check(
            "python",
            "sorted",
            &["[9007199254740993,9007199254740992,0]"],
            "[0,9007199254740992,9007199254740993]",
        );
        check(
            "python",
            "__sorted_unique",
            &[r#"["茶","a","\u8336"]"#],
            r#"["a","茶"]"#,
        );
        check("python", "min", &["[-3,0,5]"], "-3");
        check("python", "max", &["[0,9,-2]"], "9");
        check("python", "sum", &["[]"], "0");
        check("python", "all", &["[]"], "true");
        check("python", "any", &[r#"[0,false,null,"",{},[]]"#], "false");
        check("python", "count", &["[true,1,false]", "1"], "2");
        check("python", "join", &[r#"" ""#, r#"["x","y"]"#], r#""x y""#);
        assert_eq!(execute("python", "min", &["[]"]), None);
        assert_eq!(execute("python", "sorted", &[r#"[12,"2"]"#]), None);
        check("python", "sum", &["[1,2.3]"], "3.3");
        assert!(call("python", "sum", Some(&D::raw("[1]")), &[]).is_none());
        assert!(call("python", "count", None, &[D::raw("[1]"), D::int(1)]).is_none());
    }

    #[test]
    fn ruby_compact_flatten_join_and_predicates() {
        check("ruby", "join", &["[1,[],2]", r#"",""#], r#""1,,2""#);
        check("ruby", "sum", &["[1,2,-3]"], "0");
        check("ruby", "max", &["[]"], "null");
        check(
            "ruby",
            "uniq",
            &[r#"[true,1,null,1,null,"1"]"#],
            r#"[true,1,null,"1"]"#,
        );
        check("ruby", "compact", &["[false,null,0]"], "[false,0]");
        check(
            "ruby",
            "flatten",
            &[r#"[1,["a",[{"b":2}],[]],3]"#],
            r#"[1,"a",{"b":2},3]"#,
        );
        check(
            "ruby",
            "join",
            &[r#"[1,["a",null],true]"#, r#""|""#],
            r#""1|a||true""#,
        );
        check("ruby", "include?", &["[true]", "1"], "false");
        check("ruby", "any?", &["[0]"], "true");
        check("ruby", "none?", &["[false,null]"], "true");
        check("ruby", "first", &["[]"], "null");
        check("ruby", "last", &["[1,2,3]", "2"], "[2,3]");
        check("ruby", "sort", &[r#"["z","b","a"]"#], r#"["a","b","z"]"#);
        assert_eq!(execute("ruby", "uniq", &["[{},{}]"]), None);
    }

    #[test]
    fn php_preserves_sparse_keys_and_uses_string_equality() {
        let values = r#"[true,1,"1",null,false,"",2]"#;
        check(
            "php",
            "array_unique",
            &[values],
            r#"{"0":true,"3":null,"6":2}"#,
        );
        check("php", "__unique_values", &[values], "[true,null,2]");
        check("php", "array_unique", &["[1,2,2]"], "[1,2]");
        check("php", "array_sum", &[r#"[1,"2",true,null]"#], "4");
        check("php", "array_slice", &["[1,2,3,4]", "-3", "-1"], "[2,3]");
        check(
            "php",
            "implode",
            &[r#""|""#, "[1,true,false,null]"],
            r#""1|1||""#,
        );
        assert_eq!(execute("php", "array_sum", &["[2147483647,1]"]), None);
    }

    #[test]
    fn lua_preserves_one_based_ranges_and_string_byte_length() {
        check("lua", "__len", &[r#""🍵茶""#], "7");
        check("lua", "__len", &["[null,1]"], "2");
        check("lua", "__sum", &["[3,4,5]"], "12");
        check(
            "lua",
            "__sum",
            &[r#"[{"price":2},{"price":7}]"#, r#""price""#],
            "9",
        );
        check(
            "lua",
            "table.concat",
            &[r#"["a","b",2]"#, r#""-""#, "2", "3"],
            r#""b-2""#,
        );
        assert_eq!(execute("lua", "__sum", &["[{}]", r#""price""#]), None);
        assert_eq!(execute("lua", "table.concat", &["[null]"]), None);
        assert_eq!(execute("lua", "__sum", &["[9007199254740992]"]), None);
    }

    #[test]
    fn bound_nested_depth_and_output() {
        let deep = format!("{}0{}", "[".repeat(35), "]".repeat(35));
        assert_eq!(execute("ruby", "flatten", &[&deep]), None);
        let many = format!("[{}0]", "0,".repeat(MAX_ITEMS));
        assert_eq!(execute("python", "len", &[&many]), None);
    }
}
