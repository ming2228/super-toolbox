// Bounded decimal text operations. The common money path still uses i128;
// a nonterminating quotient must not silently pass through f64.
const PRECISION: usize = 80;

// For normal inputs this is a single division. Even the largest i128
// denominator leaves room to add two remainders in u128.
fn next_digit(remainder: &mut u128, divisor: u128) -> u8 {
    if let Some(n) = remainder.checked_mul(10) {
        *remainder = n % divisor;
        return (n / divisor) as u8;
    }
    let mut n = 0;
    let mut digit = 0;
    for _ in 0..10 {
        n += *remainder;
        if n >= divisor {
            n -= divisor;
            digit += 1;
        }
    }
    *remainder = n;
    digit
}

fn increment(digits: &mut Vec<u8>) {
    for c in digits.iter_mut().rev() {
        if *c < b'9' {
            *c += 1;
            return;
        }
        *c = b'0';
    }
    digits.insert(0, b'1');
}

pub(super) fn divide(a: i128, b: i128, mut scale: i32, half_even: bool) -> Option<String> {
    let negative = (a < 0) != (b < 0);
    let (a, b) = (a.unsigned_abs(), b.unsigned_abs());
    if b == 0 {
        return None;
    }
    if a == 0 {
        return Some("0".into());
    }
    let mut rem = a % b;
    let mut digits = Vec::with_capacity(PRECISION + 1);
    if a >= b {
        digits.extend_from_slice((a / b).to_string().as_bytes());
    }
    while rem != 0 && digits.len() < PRECISION {
        let d = next_digit(&mut rem, b);
        scale += 1;
        if d != 0 || !digits.is_empty() {
            digits.push(b'0' + d);
        }
    }
    if rem != 0 {
        let cmp = (rem * 2).cmp(&b);
        if cmp.is_gt() || cmp.is_eq() && (!half_even || digits.last()? % 2 == 1) {
            increment(&mut digits);
        }
    }
    while digits.last() == Some(&b'0') {
        digits.pop();
        scale -= 1;
    }
    Some(super::decimal_text(
        String::from_utf8(digits).ok()?,
        scale,
        negative,
    ))
}

// Return the original decimal quantum, including trailing zeroes.
pub(crate) fn places(s: &str) -> Option<i32> {
    let (coefficient, exponent) = s.split_once(['e', 'E']).unwrap_or((s, "0"));
    let fraction = coefficient.split_once('.').map_or(0, |(_, f)| f.len());
    let n = (fraction as i32).checked_sub(exponent.parse().ok()?)?;
    (-512..=512).contains(&n).then_some(n)
}

pub(crate) enum Rounding {
    Fixed,
    Python,
    Ruby,
}

pub(crate) fn rounded(s: &str, places_out: i32, mode: Rounding) -> Option<String> {
    if !(-512..=10_000).contains(&places_out) || s.len() > 512 {
        return None;
    }
    let scale = places(s)?;
    let negative = s.starts_with('-');
    let mut digits = s
        .trim_start_matches('-')
        .bytes()
        .take_while(|b| !matches!(b, b'e' | b'E'))
        .filter(|&b| b != b'.')
        .skip_while(|&b| b == b'0')
        .collect::<Vec<_>>();
    if !digits.iter().all(u8::is_ascii_digit) {
        return None;
    }
    let nonzero = !digits.is_empty();
    let cut = digits.len() as i32 + places_out - scale;
    if cut < 0 || !nonzero {
        digits.clear();
    } else {
        let cut = cut as usize;
        if cut < digits.len() {
            let tie_up = !matches!(mode, Rounding::Python)
                || (cut > 0 && digits[cut - 1] % 2 == 1)
                || digits[cut + 1..].iter().any(|&c| c != b'0');
            let up = digits[cut] > b'5' || digits[cut] == b'5' && tie_up;
            digits.truncate(cut);
            if up {
                increment(&mut digits);
            }
        } else {
            digits.resize(cut, b'0');
        }
    }
    if matches!(mode, Rounding::Python) && digits.len() > PRECISION {
        return None;
    }
    let negative = negative && (nonzero || matches!(mode, Rounding::Python));
    let mut result = if negative {
        String::from("-")
    } else {
        String::new()
    };
    if digits.is_empty() {
        digits.push(b'0');
    }
    let digits = String::from_utf8(digits).ok()?;
    if places_out <= 0 {
        result.push_str(&digits);
        if digits != "0" {
            result.push_str(&"0".repeat((-places_out) as usize));
        }
    } else {
        let n = places_out as usize;
        if n >= digits.len() {
            result.push_str("0.");
            result.push_str(&"0".repeat(n - digits.len()));
            result.push_str(&digits);
        } else {
            let (whole, fraction) = digits.split_at(digits.len() - n);
            result.push_str(whole);
            result.push('.');
            result.push_str(fraction);
        }
    }
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recurring_and_large_divisors() {
        assert_eq!(
            divide(1, 3, 0, false),
            Some(format!("0.{}", "3".repeat(80)))
        );
        assert_eq!(
            divide(-2, 3, 0, false),
            Some(format!("-0.{}7", "6".repeat(79)))
        );
        assert_eq!(
            divide(1, 6, 6, false),
            Some(format!("1.{}7e-7", "6".repeat(78)))
        );
        assert_eq!(divide(10, 0, 0, true), None);
        let mut rem = i128::MAX as u128 - 1;
        assert_eq!(next_digit(&mut rem, i128::MAX as u128), 9);
        assert_eq!(rem, i128::MAX as u128 - 10);
    }
    #[test]
    fn dialect_rounding() {
        for (v, p, m, want) in [
            ("1.245", 2, Rounding::Python, "1.24"),
            ("-1.245", 2, Rounding::Ruby, "-1.25"),
            ("1.255", 2, Rounding::Python, "1.26"),
            ("0.005", 2, Rounding::Python, "0.00"),
            ("1.2450001", 2, Rounding::Python, "1.25"),
            ("9.999", 2, Rounding::Fixed, "10.00"),
            ("-0.001", 2, Rounding::Fixed, "-0.00"),
            ("1.2e-7", 8, Rounding::Fixed, "0.00000012"),
            ("123.5", -1, Rounding::Ruby, "120"),
            ("5e-1", 0, Rounding::Fixed, "1"),
        ] {
            assert_eq!(rounded(v, p, m).as_deref(), Some(want));
        }
        assert_eq!(places("0.010"), Some(3));
        assert_eq!(places("1.00e-2"), Some(4));
    }
}

#[cfg(test)]
mod integration {
    use crate::transform::ir::compile;
    #[test]
    fn exact_expressions_reach_the_evaluator() {
        for (lang, src, value, expected) in [
            (
                "javascript",
                r#"return [Decimal.min(item,"1"),Decimal.max(item,"1"),Decimal.sum(item,"1")]"#,
                r#""1.245""#,
                "[1,1.245,2.245]",
            ),
            (
                "typescript",
                r#"const p=decimal(item); return [p.eq(0),p.lt(1),p.gt(1),p.cmp(1),p.lte(1),p.gte(1),p.toFixed(2)]"#,
                r#""1.245""#,
                r#"[false,false,true,1,false,true,"1.25"]"#,
            ),
            (
                "javascript",
                "return decimal(item).div(3).toFixed(4)",
                "1",
                r#""0.3333""#,
            ),
            (
                "lua",
                "return decimal(item):toFixed(2)",
                r#""-1.245""#,
                r#""-1.25""#,
            ),
            (
                "python",
                r#"return Decimal(item).quantize(Decimal("0.01"))"#,
                r#""1.245""#,
                "1.24",
            ),
            (
                "python",
                r#"return Decimal(item).quantize(Decimal("0.010"))"#,
                r#""1.245""#,
                "1.245",
            ),
            (
                "ruby",
                "return BigDecimal(item).round(2)",
                r#""1.245""#,
                "1.25",
            ),
        ] {
            assert_eq!(
                compile(lang, src, "UTC", false)
                    .and_then(|p| p.result(value, None, 0, 1))
                    .as_deref(),
                Some(expected),
                "{lang}: {src}"
            );
        }
    }
}
