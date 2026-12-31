//! Single-use helpers and array operations with no observable writes. Only
//! generate internal callbacks from an entire recognized program. The IR must
//! still validate all expressions and fall back if the input is not an array.
use crate::expr::lex;
type Tokens<'a> = &'a [&'a str];

fn name<'a>(lang: &str, x: &'a str) -> Option<&'a str> {
    let x = if lang == "php" {
        x.strip_prefix('$')?
    } else {
        x
    };
    const RESERVED: &str = "item key value index length data end nil null true false local function def \
        return do for in if then and or not else while break class global nonlocal pass lambda yield \
        import from time json string math table decimal self this ipairs pairs len array";
    if !x.starts_with(|c: char| c.is_ascii_lowercase() || c == '_')
        || !x.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        || RESERVED.split_whitespace().any(|s| s == x)
    {
        return None;
    }
    Some(x)
}

fn split<'a>(t: Tokens<'a>, x: &str) -> Option<(Tokens<'a>, Tokens<'a>)> {
    let i = t.iter().position(|&s| s == x)?;
    Some((&t[..i], &t[i + 1..]))
}

// Keep the original receiver and argument syntax. Restrict callbacks to
// reads, literals and operators so a shadowed name cannot become a global.
fn pure(t: Tokens<'_>, vars: &[&str]) -> Option<String> {
    if t.is_empty() {
        return None;
    }
    let mut stack = vec![];
    for (i, &x) in t.iter().enumerate() {
        match x {
            "(" => stack.push(")"),
            "[" => stack.push("]"),
            "{" => stack.push("}"),
            ")" | "]" | "}" if stack.pop() != Some(x) => return None,
            "," if !matches!(stack.last(), Some(&"]" | &"}")) => return None,
            _ => {}
        }
        let member = i > 0 && matches!(t[i - 1], "." | "->");
        if vars.contains(&x) || member {
            if t.get(i + 1) == Some(&"(") {
                return None;
            }
        } else if !x.starts_with(['\'', '"'])
            && !x.starts_with(|c: char| c.is_ascii_digit())
            && !matches!(
                x,
                "+" | "-"
                    | "*"
                    | "/"
                    | "%"
                    | "("
                    | ")"
                    | "["
                    | "]"
                    | "{"
                    | "}"
                    | ","
                    | "."
                    | "->"
                    | ">"
                    | "<"
                    | ">="
                    | "<="
                    | "=="
                    | "!="
                    | "~="
                    | "==="
                    | "!=="
                    | "true"
                    | "false"
                    | "True"
                    | "False"
                    | "null"
                    | "None"
                    | "nil"
            )
        {
            return None;
        }
    }
    stack.is_empty().then(|| t.concat())
}

fn input(t: Tokens<'_>) -> Option<String> {
    pure(
        t,
        &[
            "item", "value", "index", "length", "key", "$item", "$value", "$index", "$length",
            "$key",
        ],
    )
}
fn operation(lang: &str, op: &str, data: Tokens<'_>, v: &str, body: Tokens<'_>) -> Option<String> {
    let data = input(data)?;
    let arg = name(lang, v)?;
    let expr = pure(body, &[v])?;
    Some(if op == "sum" {
        if arg == "irSum" {
            return None;
        }
        format!("__ir_reduce({data},(irSum,{arg})=>irSum+({expr}),0)")
    } else {
        format!("__ir_{op}({data},{arg}=>{expr})")
    })
}

fn reduce(lang: &str, seq: Tokens<'_>, sum: &str, v: &str, rhs: Tokens<'_>) -> Option<String> {
    if sum == v {
        return None;
    }
    let seq = input(seq)?;
    let a = name(lang, sum)?;
    let b = name(lang, v)?;
    let rhs = pure(rhs, &[sum, v])?;
    Some(format!("__ir_reduce({seq},({a},{b})=>{rhs},0)"))
}

fn utc(lang: &str, t: Tokens<'_>) -> Option<String> {
    let (fmt, time) = match (lang, t) {
        (
            "python",
            ["import", "time", ";", "return", "time", ".", "strftime", "(", fmt, ",", "time", ".", "gmtime", "(", time @ .., ")", ")"],
        )
        | (
            "ruby",
            ["return", "Time", ".", "at", "(", time @ .., ")", ".", "utc", ".", "strftime", "(", fmt, ")"],
        )
        | ("php", ["return", "gmdate", "(", fmt, ",", time @ .., ")"]) => (*fmt, time),
        _ => return None,
    };
    if !fmt.starts_with(['\'', '"']) {
        return None;
    }
    let time = input(time)?;
    Some(format!("return __ir_utc({fmt},{time})"))
}

fn python(t: Tokens<'_>) -> Option<String> {
    match t {
        ["list", "(", op @ ("map" | "filter"), "(", "lambda", v, ":", rest @ .., ")", ")"] => {
            let (expr, data) = split(rest, ",")?;
            operation("python", op, data, v, expr)
        }
        ["[", rest @ .., "]"] | ["any" | "all" | "sum", "(", rest @ .., ")"] => {
            let (expr, tail) = split(rest, "for")?;
            let [v, "in", data @ ..] = tail else {
                return None;
            };
            let op = match t[0] {
                "any" => "some",
                "all" => "every",
                "sum" => "sum",
                _ if expr == [*v] && data.contains(&"if") => {
                    let (data, cond) = split(data, "if")?;
                    return operation("python", "filter", data, v, cond);
                }
                _ => "map",
            };
            operation("python", op, data, v, expr)
        }
        _ => None,
    }
}

fn ruby(t: Tokens<'_>) -> Option<String> {
    let (seq, rest) = split(t, ".")?;
    let (op, body) = match rest {
        ["map" | "collect", body @ ..] => ("map", body),
        ["select" | "filter", body @ ..] => ("filter", body),
        ["find" | "detect", body @ ..] => ("find", body),
        ["any", "?", body @ ..] => ("some", body),
        ["all", "?", body @ ..] => ("every", body),
        ["sum", body @ ..] => ("sum", body),
        ["reduce" | "inject", "(", "0", ")", "{", "|", s, ",", v, "|", rhs @ .., "}"] => {
            return reduce("ruby", seq, s, v, rhs)
        }
        _ => return None,
    };
    let ["{", "|", v, "|", expr @ .., "}"] = body else {
        return None;
    };
    operation("ruby", op, seq, v, expr)
}

fn php(t: Tokens<'_>) -> Option<String> {
    match t {
        ["array_map", "(", "fn", "(", v, ")", "=", ">", rest @ .., ")"] => {
            let (expr, data) = split(rest, ",")?;
            operation("php", "map", data, v, expr)
        }
        // array_filter alone preserves sparse numeric keys.
        ["array_values", "(", "array_filter", "(", rest @ .., ")", ")"] => {
            let (data, callback) = split(rest, ",")?;
            let ["fn", "(", v, ")", "=", ">", expr @ ..] = callback else {
                return None;
            };
            operation("php", "filter", data, v, expr)
        }
        ["array_reduce", "(", rest @ .., ",", "0", ")"] => {
            let (data, callback) = split(rest, ",")?;
            let ["fn", "(", s, ",", v, ")", "=", ">", expr @ ..] = callback else {
                return None;
            };
            reduce("php", data, s, v, expr)
        }
        _ => None,
    }
}

fn trim<'a>(t: Tokens<'a>) -> Tokens<'a> {
    let t = t.strip_prefix(&[";"]).unwrap_or(t);
    t.strip_suffix(&[";"]).unwrap_or(t)
}

// Mutating sort is only lowered when the sorted array is the sole result.
// PHP's default sort and Lua table.sort share order on bounded integers.
fn collection(lang: &str, t: Tokens<'_>) -> Option<String> {
    if lang == "lua" {
        if let ["local", out, "=", "array", "(", ")", ";", "for", i, ",", v, "in", "ipairs", "(", rest @ ..] =
            t
        {
            let (data, tail) = split(rest, "do")?;
            let data = data.strip_suffix(&[")"])?;
            let (body, after) = split(tail, "end")?;
            if trim(after) != ["return", *out]
                || out == i
                || out == v
                || i == v
                || name(lang, out).is_none()
                || name(lang, i).is_none()
            {
                return None;
            }
            if let [dest, "[", key, "]", "=", expr @ ..] = trim(body) {
                if dest == out && i == key {
                    return Some(format!("return {}", operation(lang, "map", data, v, expr)?));
                }
            }
        }
    }
    let (action, after) = split(t, ";")?;
    let [ret, rest @ ..] = after else { return None };
    if *ret != "return" {
        return None;
    }
    let values = match (lang, action) {
        ("php", ["sort", "(", x @ .., ")"]) | ("lua", ["table", ".", "sort", "(", x @ .., ")"]) => {
            x
        }
        _ => return None,
    };
    if values != rest || !matches!(values.first()?, &"item" | &"value" | &"$item" | &"$value") {
        return None;
    }
    Some(format!("return __ir_sort({})", input(values)?))
}

fn accumulator(lang: &str, t: Tokens<'_>) -> Option<String> {
    let (init, tail) = split(t, ";")?;
    let s = match (lang, init) {
        ("lua", ["local", s, "=", "0"]) => *s,
        ("ruby" | "python" | "php", [s, "=", "0"]) => *s,
        _ => return None,
    };
    let (loop_code, after) = split(tail, "return")?;
    let (data, v, body) = match (lang, trim(loop_code)) {
        ("lua", ["for", "_", ",", v, "in", "ipairs", "(", rest @ .., "end"]) => {
            let (seq, body) = split(rest, "do")?;
            if *v == "_" || s == "_" {
                return None;
            }
            (seq.strip_suffix(&[")"])?, *v, body)
        }
        ("python", ["for", v, "in", rest @ ..]) => {
            let (seq, body) = split(rest, ":")?;
            (seq, *v, body)
        }
        ("ruby", [seq @ .., "}"]) => {
            let (seq, body) = split(seq, ".")?;
            let ["each", "{", "|", v, "|", body @ ..] = body else {
                return None;
            };
            (seq, *v, body)
        }
        ("php", ["foreach", "(", rest @ .., "}"]) => {
            let (seq, body) = split(rest, "as")?;
            let [v, ")", "{", body @ .., ";"] = body else {
                return None;
            };
            (seq, *v, body)
        }
        _ => return None,
    };
    let rhs = match trim(body) {
        [lhs, "=", a, "+", expr @ ..] if *lhs == s && *a == s && !expr.is_empty() => {
            trim(body).get(2..)?
        }
        [lhs, "+", "=", expr @ ..] if lang != "lua" && *lhs == s => {
            let mut rebuilt = vec![s, "+", "("];
            rebuilt.extend_from_slice(expr);
            rebuilt.push(")");
            return finish_loop(lang, s, v, &reduce(lang, data, s, v, &rebuilt)?, after);
        }
        _ => return None,
    };
    finish_loop(lang, s, v, &reduce(lang, data, s, v, rhs)?, after)
}
fn finish_loop(lang: &str, s: &str, v: &str, call: &str, after: Tokens<'_>) -> Option<String> {
    if after.is_empty() || after.contains(&v) || after.contains(&";") || after.contains(&"=") {
        return None;
    }
    let prefix = if lang == "lua" { "local " } else { "" };
    Some(format!("{prefix}{s}={call};return {}", after.join(" ")))
}

// Direct single-use functions become one binding. This evaluates the argument
// exactly once, including when the expression uses it repeatedly.
fn helper(lang: &str, t: Tokens<'_>) -> Option<String> {
    let (f, v, expr, call) = match (lang, t) {
        ("lua", ["local", "function", f, "(", v, ")", rest @ ..]) => {
            let (body, after) = split(rest, "end")?;
            (*f, *v, trim(body).strip_prefix(&["return"])?, trim(after))
        }
        ("python", ["def", f, "(", v, ")", ":", rest @ ..]) => {
            let (body, after) = split(trim(rest).strip_prefix(&["return"])?, ";")?;
            (*f, *v, body, after)
        }
        ("ruby", [f, "=", "->", "(", v, ")", "{", rest @ ..]) => {
            let (body, after) = split(rest, "}")?;
            (*f, *v, body, after.strip_prefix(&[";"])?)
        }
        ("php", [f, "=", "fn", "(", v, ")", "=", ">", rest @ ..]) => {
            let (body, after) = split(rest, ";")?;
            (*f, *v, body, after)
        }
        _ => return None,
    };
    name(lang, v)?;
    name(lang, f)?;
    if f == v {
        return None;
    }
    let arg = match call {
        ["return", target, ".", "call", "(", arg @ .., ")"] if lang == "ruby" && *target == f => {
            arg
        }
        ["return", target, "(", arg @ .., ")"] if lang != "ruby" && *target == f => arg,
        _ => return None,
    };
    if arg.contains(&",") {
        return None;
    }
    let arg = input(arg)?;
    let expr = pure(expr, &[v])?;
    let prefix = if lang == "lua" { "local " } else { "" };
    Some(format!("{prefix}{v}={arg};return {expr}"))
}

pub(crate) fn lower(lang: &str, src: &str) -> Option<String> {
    if src.len() > 4096
        || src.contains("__ir_")
        || !matches!(lang, "ruby" | "php" | "python" | "lua")
    {
        return None;
    }
    let src = src.trim_end();
    let src = if lang == "php" {
        src.strip_suffix(';')?
    } else {
        src
    };
    let lines: Vec<_> = src.lines().filter(|l| !l.trim().is_empty()).collect();
    if lang == "python" {
        for (i, line) in lines.iter().enumerate() {
            let block = i > 0 && lines[i - 1].trim_end().ends_with(':');
            if block != line.starts_with(' ') || line.contains('\t') {
                return None;
            }
        }
    }
    if lang == "python" {
        let first = lines.first()?;
        if !first.starts_with("return ") && !first.starts_with("import ") {
            if !lines.last()?.starts_with("return ") {
                return None;
            }
            if !first.starts_with("def ") && !lines.get(1)?.starts_with("for ") {
                return None;
            }
        }
    }
    let mut tokens = vec![];
    for line in lines {
        if !tokens.is_empty() && tokens.last() != Some(&";") {
            tokens.push(";")
        }
        let parts = lex(line).ok()?;
        if lang == "php"
            && parts.windows(3).any(|p| {
                p[1] == "["
                    && (p[0].starts_with('$') || matches!(p[0], "]" | ")"))
                    && !p[2].bytes().all(|b| b.is_ascii_digit())
            })
        {
            // JSON objects are stdClass in PHP and require ->field access.
            return None;
        }
        for pair in parts.windows(2) {
            // Ruby "f [arg]" can be a method call, not a subscript.
            if (lang == "ruby"
                && pair[1] == "["
                && (pair[0].ends_with(']')
                    || name(lang, pair[0]).is_some()
                    || matches!(pair[0], "item" | "value"))
                || pair == ["+", "="]
                || pair == ["=", ">"])
                && pair[0].as_ptr().wrapping_add(pair[0].len()) != pair[1].as_ptr()
            {
                return None;
            }
        }
        tokens.extend(parts);
        if tokens.len() > 128 {
            return None;
        }
    }
    let t = tokens.as_slice();
    let mut code = if let (
        "python",
        ["import", "re", ";", "return", "re", ".", "sub", "(", p, ",", replacement, ",", rest @ .., ")"],
    ) = (lang, t)
    {
        if !p.starts_with(['\'', '"']) || !replacement.starts_with(['\'', '"']) {
            return None;
        }
        format!("return __ir_re_sub({p},{replacement},{})", input(rest)?)
    } else if let (
        "ruby",
        ["return", receiver @ .., ".", "gsub", "(", "/", "[", lo, "-", hi, "]", "+", "/", ",", replacement, ")"],
    ) = (lang, t)
    {
        if !matches!((*lo, *hi), ("0", "9") | ("a", "z") | ("A", "Z"))
            || !replacement.starts_with(['\'', '"'])
        {
            return None;
        }
        format!(
            "return __ir_gsub({}, '[{lo}-{hi}]+', {replacement})",
            input(receiver)?
        )
    } else if let Some(code) = utc(lang, t) {
        code
    } else if let Some(expr) = t.strip_prefix(&["return"]) {
        let call = match lang {
            "python" => python(expr),
            "ruby" => ruby(expr),
            "php" => php(expr),
            _ => None,
        }?;
        format!("return {call}")
    } else {
        collection(lang, t)
            .or_else(|| accumulator(lang, t))
            .or_else(|| helper(lang, t))?
    };
    if lang == "php" {
        code.push(';')
    }
    Some(code)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accumulators_preserve_scope() {
        let script = r#"local s=0; for _,v in ipairs({item.quantity,index}) do s=s+v end; return {item.order_id,index,s,decimal(item.quantity):plus("0.25")}"#;
        assert_eq!(
            lower("lua", script).unwrap().replace(" ", ""),
            r#"locals=__ir_reduce({item.quantity,index},(s,v)=>s+v,0);return{item.order_id,index,s,decimal(item.quantity):plus("0.25")}"#
        );
        for (lang, src) in [
            (
                "lua",
                "local s=0\nfor _,v in ipairs(item.prices) do\n s=s+v\nend\nreturn s",
            ),
            (
                "php",
                "$s=0;foreach($item->prices as $v){$s+=$v;}return $s;",
            ),
            (
                "python",
                "s=0\nfor v in item['prices']:\n    s += v\nreturn s",
            ),
            ("ruby", "s=0; item['prices'].each { |v| s+=v }; return s"),
        ] {
            assert!(lower(lang, src).unwrap().contains("__ir_reduce"), "{src}");
        }
    }
    #[test]
    fn callbacks() {
        for (lang, src, op) in [
            ("python", "return [x['p'] for x in item]", "map"),
            ("python", "return [v for v in item if v > 2]", "filter"),
            ("python", "return list(map(lambda v:v+1,item))", "map"),
            ("python", "return all(v>1 for v in item)", "every"),
            ("python", "return sum(v['p'] for v in item)", "reduce"),
            ("ruby", "return item.any? {|v|v>1}", "some"),
            ("ruby", "return item.find {|v|v>1}", "find"),
            ("ruby", "return item.inject(0) {|s,v|s+v}", "reduce"),
            ("php", "return array_map(fn($v)=>$v->x,$item);", "map"),
            (
                "php",
                "return array_values(array_filter($item,fn($v)=>$v>1));",
                "filter",
            ),
            (
                "php",
                "return array_reduce($item,fn($s,$v)=>$s+$v,0);",
                "reduce",
            ),
        ] {
            assert!(
                lower(lang, src)
                    .unwrap()
                    .starts_with(&format!("return __ir_{op}(")),
                "{src}"
            )
        }
    }
    #[test]
    fn single_use_helpers() {
        for (lang, src) in [
            ("ruby", "f=->(x){x+x};return f.call(item)"),
            ("lua", "local function f(x) return x+x end;return f(item)"),
            ("python", "def f(x):\n    return x+x\nreturn f(item)"),
            ("php", "$f=fn($x)=>$x+$x;return $f($item);"),
        ] {
            assert!(lower(lang, src).unwrap().contains(";return "))
        }
    }
    #[test]
    fn utc_forms() {
        for (lang, src) in [
            (
                "python",
                "import time\nreturn time.strftime('%Y',time.gmtime(item))",
            ),
            ("php", "return gmdate('Y',$item);"),
            ("ruby", "return Time.at(item).utc.strftime('%Y')"),
        ] {
            assert!(lower(lang, src).unwrap().contains("__ir_utc("))
        }
    }
    #[test]
    fn unsafe_callbacks_stay_in_runtime() {
        for (lang, src) in [
            (
                "lua",
                "local s=0; for _,v in ipairs(item) do s=s+v end; return v",
            ),
            (
                "lua",
                "local s=0; for _,v in ipairs(item) do s=s+_ end; return s",
            ),
            ("python", "return [other(v) for v in item]"),
            ("python", "def f(x): return f(x)\nreturn f(item)"),
            ("ruby", "return item.select{|v|v.clear()}"),
            ("php", "return array_filter($item,fn($v)=>$v>1);"),
            ("php", "return array_map(fn($v)=>$v->field=1,$item);"),
            ("php", "return array_map(fn($v)=>$v,$item,$other);"),
            ("php", "return array_map(fn($v)=>$v['price'],$item);"),
            ("python", "return __ir_some(item,x=>x)"),
        ] {
            assert_eq!(lower(lang, src), None, "{src}")
        }
    }
    #[test]
    fn lua_time_calls() {
        for (script, want) in [
            ("return os.date('!%Y-%m-%d',item.t)", r#""2100-01-01""#),
            (
                "return os.date('!%H:%M',math.floor(item.ms/1000)+28800)",
                r#""08:00""#,
            ),
            ("return os.difftime(item.t,4102444810)", "-10"),
            (
                "item.t=os.date('!%Y',item.t);return item",
                r#"{"t":"2100","ms":999}"#,
            ),
        ] {
            let p = crate::transform::ir::compile("lua", script, "", false).expect(script);
            assert_eq!(
                p.result(r#"{"t":4102444800,"ms":999}"#, None, 0, 1)
                    .as_deref(),
                Some(want),
                "{script}"
            );
        }
        for script in [
            "return os.date('%Y',item)",
            "return os.date('!%Y')",
            "return os.time()",
            "return os.getenv('HOME')",
            "local os=item;return os.date('!%Y',0)",
            "return tostring(os.difftime(3,1))",
        ] {
            assert_eq!(
                crate::transform::ir::compile("lua", script, "", false)
                    .and_then(|p| p.result("0", None, 0, 1)),
                None,
                "{script}"
            );
        }
    }

    #[test]
    fn lowered_calls_run_in_ir() {
        for (lang, script, source, expected) in [
            (
                "python",
                "s=0\nfor v in item:\n    s+=v\nreturn s",
                "[1,2,3]",
                "6",
            ),
            (
                "ruby",
                "s=0; item.each { |v| s+=v }; return s",
                "[1,2,3]",
                "6",
            ),
            (
                "php",
                "$s=0;foreach($item as $v){$s+=$v;}return $s;",
                "[1,2,3]",
                "6",
            ),
            (
                "python",
                "def f(x):\n    return x+x\nreturn f(item[0])",
                "[1,2,3]",
                "2",
            ),
            (
                "ruby",
                "f=->(x){x+x};return f.call(item[0])",
                "[1,2,3]",
                "2",
            ),
            (
                "php",
                "$f=fn($x)=>$x+$x;return $f($item[0]);",
                "[1,2,3]",
                "2",
            ),
            (
                "php",
                "return array_values(array_filter($item,fn($v)=>$v>1));",
                "[1,2,3]",
                "[2,3]",
            ),
            (
                "lua",
                r#"local s=0; for _,v in ipairs({item.quantity,index}) do s=s+v end; return {item.order_id,index,s,decimal(item.quantity):plus("0.25")}"#,
                r#"{"quantity":3,"order_id":"id"}"#,
                r#"["id",1,4,3.25]"#,
            ),
            (
                "python",
                "return [x + 1 for x in item]",
                "[1,2,3]",
                "[2,3,4]",
            ),
            ("ruby", "return item.find { |x| x>5 }", "[1,2,3]", "null"),
            (
                "php",
                "return array_reduce($item, fn($s,$x)=>$s+$x, 0);",
                "[1,2,3]",
                "6",
            ),
            (
                "python",
                "import time\nreturn time.strftime('%Y',time.gmtime(item))",
                "1800000000",
                r#""2027""#,
            ),
            (
                "ruby",
                "return Time.at(item).utc.strftime('%Y')",
                "1800000000",
                r#""2027""#,
            ),
            (
                "php",
                "return gmdate('Y',$item);",
                "1800000000",
                r#""2027""#,
            ),
        ] {
            let p = crate::transform::ir::compile(lang, script, "", false)
                .unwrap_or_else(|| panic!("unexpected fallback {script}"));
            assert_eq!(
                p.result(source, None, 1, 3).as_deref(),
                Some(expected),
                "{script}"
            );
        }
    }
}
