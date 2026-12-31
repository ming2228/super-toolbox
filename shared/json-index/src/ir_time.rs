//! Only explicit UTC conversions. Lua uses 64-bit timestamps, while PHP WASI
//! and the existing portable subset use a narrower epoch range.
use crate::ir_dates;

pub(crate) fn format(lang: &str, pattern: &str, seconds: i64) -> Option<String> {
    if pattern.len() > 256 || pattern.contains('\0') {
        return None;
    }
    let pattern = if lang == "lua" {
        let utc = pattern.strip_prefix('!')?;
        // Lua returns a table for *t, including when followed by more text.
        if utc.starts_with("*t") {
            return None;
        }
        utc
    } else {
        if !(0..=i32::MAX as i64).contains(&seconds) {
            return None;
        }
        pattern
    };
    let php = match lang {
        "php" => true,
        "python" | "ruby" | "lua" => false,
        _ => return None,
    };
    let iso = ir_dates::iso(seconds.checked_mul(1000)?)?;
    let mut out = String::new();
    let mut chars = pattern.chars();
    while let Some(c) = chars.next() {
        let code = if php {
            if c == '\\' {
                return None;
            }
            if !c.is_ascii_alphabetic() {
                out.push(c);
                continue;
            }
            c
        } else if c == '%' {
            chars.next()?
        } else {
            out.push(c);
            continue;
        };
        out.push_str(match (php, code) {
            (_, 'Y') => &iso[..4],
            (_, 'y') => &iso[2..4],
            (_, 'm') => &iso[5..7],
            (_, 'd') => &iso[8..10],
            (_, 'H') => &iso[11..13],
            (false, 'M') | (true, 'i') => &iso[14..16],
            (false, 'S') | (true, 's') => &iso[17..19],
            (false, '%') => "%",
            _ => return None,
        });
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lua_explicit_utc_only() {
        for (s, expected) in [
            (-1, "1969-12-31 23:59:59"),
            (2147483648, "2038-01-19 03:14:08"),
            (4102444800, "2100-01-01 00:00:00"),
        ] {
            assert_eq!(
                format("lua", "!%Y-%m-%d %H:%M:%S", s).as_deref(),
                Some(expected)
            );
        }
        for fmt in ["!*t", "!*text", "!%Z", "!%Y\0", "%Y", "!%"] {
            assert_eq!(format("lua", fmt, 0), None);
        }
        assert_eq!(format("lua", &"!".repeat(257), 0), None);
        assert_eq!(format("lua", "!%Y", i64::MAX), None);
    }

    #[test]
    fn explicit_utc_matches_pinned_wasi() {
        for (lang, p) in [
            ("python", "%Y-%m-%d %H:%M:%S"),
            ("ruby", "%Y-%m-%d %H:%M:%S"),
            ("php", "Y-m-d H:i:s"),
        ] {
            assert_eq!(
                format(lang, p, 1_800_000_000).as_deref(),
                Some("2027-01-15 08:00:00")
            );
            assert_eq!(format(lang, p, 0).as_deref(), Some("1970-01-01 00:00:00"));
            assert_eq!(format(lang, p, 2_147_483_648), None);
        }
        assert_eq!(format("ruby", "%Z", 0), None);
        assert_eq!(format("php", "M", 0), None);
        assert_eq!(format("lua", "%Y", 0), None);
    }
}
