//! Lower a bounded, single-use JS helper or accumulator to the existing IR
//! grammar. No code is executed here. Unknown syntax remains in the sandbox.
use crate::expr::lex;

fn local(name: &str) -> bool {
    name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && !"item value key index length JSON Math Number String Boolean Decimal Object Array Date dayjs undefined NaN Infinity this arguments eval globalThis constructor __proto__ async await break case catch class const continue debugger default delete do else enum export extends false finally for function if implements import in instanceof interface let new null of package private protected public return static super switch throw true try typeof var void while with yield".split_whitespace().any(|s|s==name)
}

fn lines<'a>(mut t: &'a [&'a str]) -> &'a [&'a str] {
    while let Some(rest) = t.strip_prefix(&["\n"]) {
        t = rest
    }
    t
}

fn trim_body<'a>(mut t: &'a [&'a str]) -> &'a [&'a str] {
    t = lines(t);
    while let Some(rest) = t.strip_suffix(&["\n"]) {
        t = rest
    }
    t.strip_suffix(&[";"]).unwrap_or(t)
}

fn path(t: &[&str]) -> bool {
    let Some((root, mut rest)) = t.split_first() else {
        return false;
    };
    if !matches!(*root, "item" | "value") {
        return false;
    }
    while let [".", name, tail @ ..] = rest {
        if !name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') {
            return false;
        }
        rest = tail;
    }
    rest.is_empty()
}

// Restrict helper bodies to input reads, operators and pure built-ins.
// The expression parser still has to accept every operator and argument.
fn pure(t: &[&str], vars: &[&str]) -> bool {
    if t.is_empty() {
        return false;
    }
    for (i, &x) in t.iter().enumerate() {
        let prev = i.checked_sub(1).map(|k| t[k]);
        let call = t.get(i + 1) == Some(&"(");
        if x.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_' || c == '$') {
            if call {
                if prev == Some(".") {
                    if !matches!(
                        x,
                        "abs"
                            | "ceil"
                            | "floor"
                            | "round"
                            | "trunc"
                            | "min"
                            | "max"
                            | "sqrt"
                            | "pow"
                            | "parse"
                            | "stringify"
                            | "trim"
                            | "toUpperCase"
                            | "toLowerCase"
                            | "includes"
                            | "substring"
                            | "slice"
                            | "startsWith"
                            | "endsWith"
                            | "indexOf"
                            | "join"
                            | "split"
                            | "isArray"
                            | "isInteger"
                            | "isFinite"
                    ) {
                        return false;
                    }
                } else if !matches!(
                    x,
                    "Number" | "String" | "Boolean" | "parseInt" | "parseFloat"
                ) {
                    return false;
                }
            } else if prev != Some(".")
                && !vars.contains(&x)
                && !matches!(
                    x,
                    "item"
                        | "value"
                        | "index"
                        | "length"
                        | "key"
                        | "true"
                        | "false"
                        | "null"
                        | "undefined"
                        | "Math"
                        | "JSON"
                        | "Array"
                        | "Number"
                        | "typeof"
                )
            {
                return false;
            }
        } else if x.starts_with(['\'', '"']) || x.starts_with(|c: char| c.is_ascii_digit()) {
            continue;
        } else if !matches!(
            x,
            "." | "("
                | ")"
                | "["
                | "]"
                | "+"
                | "-"
                | "*"
                | "/"
                | "%"
                | "!"
                | ","
                | "==="
                | "!=="
                | "&&"
                | "||"
                | ">"
                | "<"
                | ">="
                | "<="
                | "?"
                | ":"
        ) {
            return false;
        }
    }
    true
}

fn loop_program(t: &[&str]) -> Option<String> {
    let ["let", sum, "=", initial, sep, tail @ ..] = t else {
        return None;
    };
    if !local(sum)
        || !matches!(*sep, ";" | "\n")
        || !initial.starts_with(|c: char| c.is_ascii_digit())
    {
        return None;
    }
    let tail = lines(tail);
    let (source, row, body, after) = if let ["for", "(", kind, row, "of", rest @ ..] = tail {
        if !matches!(*kind, "let" | "const") {
            return None;
        }
        let end = rest.iter().position(|&v| v == ")")?;
        let block = lines(&rest[end + 1..]).strip_prefix(&["{"])?;
        let close = block.iter().position(|&v| v == "}")?;
        (
            &rest[..end],
            *row,
            trim_body(&block[..close]),
            &block[close + 1..],
        )
    } else {
        let pos = tail.windows(3).position(|w| w == [".", "forEach", "("])?;
        let (row, rest) = match &tail[pos + 3..] {
            [row, "=", ">", rest @ ..] | ["(", row, ")", "=", ">", rest @ ..] => (*row, rest),
            _ => return None,
        };
        let rest = lines(rest);
        let (body, after) = if let Some(block) = rest.strip_prefix(&["{"]) {
            let close = block.iter().position(|&v| v == "}")?;
            (
                trim_body(&block[..close]),
                lines(&block[close + 1..]).strip_prefix(&[")"])?,
            )
        } else {
            let end = rest.iter().position(|&v| matches!(v, ";" | "\n"))?;
            (rest[..end].strip_suffix(&[")"])?, &rest[end..])
        };
        if !matches!(after.first(), Some(&";" | &"\n")) {
            return None;
        }
        (&tail[..pos], row, body, after)
    };
    if !path(source) || !local(row) || row == *sum {
        return None;
    }
    let [lhs, op, "=", rhs @ ..] = body else {
        return None;
    };
    if lhs != sum || !matches!(*op, "+" | "-" | "*" | "/" | "%") || !pure(rhs, &[row, sum]) {
        return None;
    }
    let after = trim_body(after.strip_prefix(&[";"]).unwrap_or(after));
    if after != ["return", *sum] {
        return None;
    }
    Some(format!(
        "return {}.reduce(({sum},{row})=>{sum}{op}({}),{initial})",
        source.join(""),
        rhs.join(" ")
    ))
}

fn helper(t: &[&str]) -> Option<String> {
    let (arrow, name, rest) = match t {
        ["const", f, "=", rest @ ..] => (true, *f, rest),
        ["function", f, rest @ ..] => (false, *f, rest),
        _ => return None,
    };
    if !local(name) {
        return None;
    }
    let (vars, rest) = match rest {
        ["(", a, ")", rest @ ..] => (vec![*a], rest),
        ["(", a, ",", b, ")", rest @ ..] if a != b => (vec![*a, *b], rest),
        [a, rest @ ..] if arrow => (vec![*a], rest),
        _ => return None,
    };
    if vars.iter().any(|x| !local(x) || *x == name) {
        return None;
    }
    let rest = if arrow {
        rest.strip_prefix(&["=", ">"])?
    } else {
        rest
    };
    let rest = lines(rest);
    let (body, after) = if let Some(block) = rest.strip_prefix(&["{"]) {
        let close = block.iter().position(|&v| v == "}")?;
        let body = trim_body(&block[..close]).strip_prefix(&["return"])?;
        let after = &block[close + 1..];
        if arrow && !matches!(after.first(), Some(&";" | &"\n")) {
            return None;
        }
        (body, after)
    } else if arrow {
        let end = rest.iter().position(|&v| matches!(v, ";" | "\n"))?;
        (&rest[..end], &rest[end..])
    } else {
        return None;
    };
    if !pure(body, &vars)
        || body
            .iter()
            .enumerate()
            .any(|(i, t)| *t == name && (i == 0 || body[i - 1] != "."))
    {
        return None;
    }
    let call = trim_body(after.strip_prefix(&[";"]).unwrap_or(after)).strip_prefix(&["return"])?;
    // Bind each argument once in source order. A later argument cannot see
    // an earlier binding, since none may refer to a helper parameter.
    if call.first() == Some(&name) {
        let args = call[1..].strip_prefix(&["("])?.strip_suffix(&[")"])?;
        if args.iter().any(|arg| vars.contains(arg) || *arg == name) {
            return None;
        }
        let args = args.split(|v| *v == ",").collect::<Vec<_>>();
        if args.len() != vars.len() {
            return None;
        }
        let mut code = String::new();
        for (param, arg) in vars.iter().zip(args) {
            if !pure(arg, &[]) {
                return None;
            }
            code.push_str(&format!("const {param}={};", arg.join(" ")));
        }
        return Some(format!("{code}return {}", body.join(" ")));
    }
    let i = call.iter().position(|&v| v == "(")?.checked_sub(2)?;
    if !path(&call[..i]) {
        return None;
    }
    let method = call[i + 1];
    let lambda = format!("({})=>{}", vars.join(","), body.join(" "));
    let args = match &call[i..] {
        [".", "map" | "filter" | "find" | "some" | "every", "(", f, ")"] if *f == name => lambda,
        [".", "reduce", "(", f, ",", init, ")"]
            if *f == name && vars.len() == 2 && init.starts_with(|c: char| c.is_ascii_digit()) =>
        {
            format!("{lambda},{init}")
        }
        _ => return None,
    };
    Some(format!("return {}.{method}({args})", call[..i].join("")))
}

pub(crate) fn lower(code: &str) -> Option<String> {
    let code = code.trim();
    if code.len() > 4096
        || !(code.starts_with("let ")
            || code.starts_with("const ")
            || code.starts_with("function "))
        || code.contains("//")
        || code.contains("/*")
        || code.contains('\\')
    {
        return None;
    }
    let mut tokens = vec![];
    for line in code.lines() {
        if !tokens.is_empty() {
            tokens.push("\n")
        }
        tokens.extend(lex(line).ok()?);
        if tokens.len() > 128 {
            return None;
        }
    }
    // Do not fuse separated tokens into an assignment/arrow.
    for pair in tokens.windows(2) {
        if matches!(pair, ["=", ">"] | ["+" | "-" | "*" | "/" | "%", "="])
            && pair[0].as_ptr().wrapping_add(1) != pair[1].as_ptr()
        {
            return None;
        }
    }
    if tokens.first() == Some(&"let") {
        loop_program(&tokens)
    } else {
        helper(&tokens)
    }
}

#[cfg(test)]
mod tests {
    use super::lower;
    #[test]
    fn accumulators() {
        for code in [
            "let sum=0;for(const x of item.rows){sum+=x.price;}return sum",
            "let sum = 0\nfor(let x of item.rows) {\n sum += x.price;\n}\nreturn sum;",
            "let sum=0;item.rows.forEach(x=>sum+=x.price);return sum",
            "let sum=0;item.rows.forEach((x)=>{sum+=x.price;});return sum",
        ] {
            assert_eq!(
                lower(code).as_deref(),
                Some("return item.rows.reduce((sum,x)=>sum+(x . price),0)"),
                "{code}"
            );
        }
    }
    #[test]
    fn pure_helpers() {
        assert_eq!(
            lower("function mul(a,b){return a*b;}return mul(item.price,item.quantity)").as_deref(),
            Some("const a=item . price;const b=item . quantity;return a * b")
        );
        assert_eq!(
            lower("const f=x=>Math.floor(x/100);return f(item.price)").as_deref(),
            Some("const x=item . price;return Math . floor ( x / 100 )")
        );
        assert_eq!(
            lower("const f=(x)=>{return x.price};return item.orders.map(f)").as_deref(),
            Some("return item.orders.map((x)=>x . price)")
        );
        assert_eq!(
            lower("function f(s,x){return s+x.price}\nreturn item.orders.reduce(f,0)").as_deref(),
            Some("return item.orders.reduce((s,x)=>s + x . price,0)")
        );
    }
    #[test]
    fn dynamic_shadowed_or_impure() {
        for code in [
            "let sum=0;for(const x of item.rows){sum+=x.price;break}return sum",
            "let sum=0;for(const x of item.rows){sum+=x.price;x.a=1}return sum",
            "let sum=0;for(const sum of item.rows){sum+=sum.price}return sum",
            "let sum=0;for(const x of item.rows){sum += x.pop()}return sum",
            "let sum=0;for(const x of item.rows){sum + = x.price}return sum",
            "let sum=0;item.rows.forEach(x=>sum+=sideEffect());return sum",
            "const f = x => x++ ;return f(item.price)",
            "function f(a,b){return a+b}return f(item.price,a)",
            "function f(a){return\na}return f(item.price)",
            "function f(a){return f(a)}return f(item.price)",
            "function f(a){return a * factor}return f(item.price)",
            "function f(a){return this.a}return f(item.price)",
            "function f(a){return a}return\nf(item.price)",
            "const f=x=>x;return f(x)",
            "const f=x=>x;return item.map(f, extra)",
            "const f=x=>x;return item.map(f);doMore()",
            "const f=x=>x\n+1;return f(item.price)",
            "const f=x = >x;return f(item.price)",
        ] {
            assert!(lower(code).is_none(), "{code}");
        }
    }
}
