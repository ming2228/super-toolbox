//! Date and dayjs operations shared by native and WASM expressions.
//! None asks the original runtime to interpret the input, including invalid
//! dates (NaN is observable), nonstandard syntax and historical/DST offsets.
//! The server's own timezone is never used.
use std::fmt::Write;

const MINUTE: i64 = 60_000;
const DAY: i64 = 1_440 * MINUTE;
const LIMIT: i64 = 8_640_000_000_000_000;

pub(crate) fn time_clip(value: f64) -> Option<i64> {
    (value.abs() <= LIMIT as f64).then(|| value.trunc() as i64)
}

// Minutes east of UTC. Only accept regions in a known fixed-offset period.
// In particular, mainland China observed summer time in 1986–1991.
fn offset(tz: &str, timestamp: i64) -> Option<i64> {
    match tz {
        "UTC" | "GMT" | "Etc/UTC" | "Etc/GMT" => return Some(0),
        _ if tz.starts_with("Etc/GMT") => {
            // IANA Etc/GMT signs are opposite to ISO-8601 offset signs.
            let hours = tz[7..].parse::<i64>().ok()?;
            return (-14..=12).contains(&hours).then(|| -hours * 60);
        }
        _ => {}
    }
    if !(first_day(1992) * DAY..first_day(2100) * DAY).contains(&timestamp) {
        return None;
    }
    Some(match tz {
        "Asia/Shanghai" | "Asia/Hong_Kong" | "Asia/Macau" | "Asia/Taipei" | "Asia/Singapore"
        | "Asia/Kuala_Lumpur" => 480,
        "Asia/Tokyo" | "Asia/Seoul" => 540,
        "Asia/Kolkata" | "Asia/Calcutta" => 330,
        "Asia/Bangkok" => 420,
        _ => return None,
    })
}

// Gregorian calendar, day zero = 1970-01-01.
const fn first_day(year: i64) -> i64 {
    let y = year - 1;
    y * 365 + y / 4 - y / 100 + y / 400 - 719_162
}

fn months(year: i64) -> &'static [i64; 13] {
    if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) {
        &[0, 31, 60, 91, 121, 152, 182, 213, 244, 274, 305, 335, 366]
    } else {
        &[0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334, 365]
    }
}

fn digits(input: &[u8]) -> Option<i64> {
    let mut n = 0;
    for b in input {
        if !b.is_ascii_digit() {
            return None;
        }
        n = n * 10 + i64::from(*b - b'0');
    }
    Some(n)
}

fn zone(tail: &[u8]) -> Option<i64> {
    if tail == b"Z" {
        return Some(0);
    }
    let sign = match tail.first()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let h = digits(tail.get(1..3)?)?;
    let m = digits(match tail.len() {
        5 => &tail[3..],
        6 if tail[3] == b':' => &tail[4..],
        _ => return None,
    })?;
    (h < 24 && m < 60).then_some(sign * (h * 60 + m))
}

pub(crate) fn parse(text: &str, tz: &str, dayjs: bool) -> Option<i64> {
    let b = text.as_bytes();
    if b.len() < 10 || b.len() > 64 || !matches!(b[4], b'-' | b'/') || b[7] != b[4] {
        return None;
    }
    let year = digits(&b[..4])?;
    let month = digits(&b[5..7])? as usize;
    let day = digits(&b[8..10])?;
    let starts = months(year);
    if year < 1000
        || !(1..=12).contains(&month)
        || day < 1
        || day > starts[month] - starts[month - 1]
    {
        return None;
    }
    let mut stamp = (first_day(year) + starts[month - 1] + day - 1) * DAY;
    if b.len() == 10 {
        // ISO date without time is UTC for Date, but local for dayjs.
        if !dayjs && b[4] == b'-' {
            return Some(stamp);
        }
        return Some(stamp - offset(tz, stamp)? * MINUTE);
    }
    if b.len() < 16 || !(b[10] == b' ' || (b[10] == b'T' && b[4] == b'-')) || b[13] != b':' {
        return None;
    }
    let hour = digits(&b[11..13])?;
    let minute = digits(&b[14..16])?;
    if hour >= 24 || minute >= 60 {
        return None;
    }
    stamp += (hour * 60 + minute) * MINUTE;
    let mut tail = &b[16..];
    if tail.starts_with(b":") {
        let sec = digits(tail.get(1..3)?)?;
        if sec >= 60 {
            return None;
        }
        stamp += sec * 1000;
        tail = &tail[3..];
        if let Some(fraction) = tail.strip_prefix(b".") {
            let n = fraction.iter().take_while(|c| c.is_ascii_digit()).count();
            if n == 0 {
                return None;
            }
            tail = &fraction[n..];
            // dayjs parses local fractions as a literal millisecond number.
            let value = digits(&fraction[..n.min(3)])?;
            stamp += if dayjs && tail.is_empty() {
                value
            } else {
                value * [1000, 100, 10, 1][n.min(3)]
            };
        }
    }
    let east = if tail.is_empty() {
        offset(tz, stamp)?
    } else {
        zone(tail)?
    };
    Some(stamp - east * MINUTE)
}

struct Civil {
    year: i64,
    month: usize,
    date: i64,
    weekday: usize,
    hour: i64,
    minute: i64,
    second: i64,
    milli: i64,
}
fn civil(stamp: i64) -> Option<Civil> {
    let day = stamp.div_euclid(DAY);
    if !(first_day(1000)..first_day(10000)).contains(&day) {
        return None;
    }
    // There are exactly 146097 days in a 400 year Gregorian cycle.
    let mut year = (day + 719_162) * 400 / 146097 + 1;
    if day < first_day(year) {
        year -= 1
    } else if day >= first_day(year + 1) {
        year += 1
    }
    let ordinal = day - first_day(year);
    let starts = months(year);
    let month = starts.partition_point(|&s| s <= ordinal) - 1;
    let t = stamp.rem_euclid(DAY);
    Some(Civil {
        year,
        month,
        date: ordinal - starts[month] + 1,
        weekday: (day + 4).rem_euclid(7) as usize,
        hour: t / 3_600_000,
        minute: t / MINUTE % 60,
        second: t / 1000 % 60,
        milli: t % 1000,
    })
}

pub(crate) fn number(ms: i64, tz: &str, method: &str) -> Option<i64> {
    if ms.unsigned_abs() > LIMIT as u64 {
        return None;
    }
    match method {
        "getTime" | "valueOf" => return Some(ms),
        "unix" => return Some(ms.div_euclid(1000)),
        "utcOffset" => return offset(tz, ms),
        "getTimezoneOffset" => return Some(-offset(tz, ms)?),
        _ => {}
    }
    let p = civil(if method.starts_with("getUTC") {
        ms
    } else {
        ms + offset(tz, ms)? * MINUTE
    })?;
    Some(match method {
        "getFullYear" | "getUTCFullYear" | "year" => p.year,
        "getMonth" | "getUTCMonth" | "month" => p.month as i64,
        "getDate" | "getUTCDate" | "date" => p.date,
        "getDay" | "getUTCDay" | "day" => p.weekday as i64,
        "getHours" | "getUTCHours" | "hour" => p.hour,
        "getMinutes" | "getUTCMinutes" | "minute" => p.minute,
        "getSeconds" | "getUTCSeconds" | "second" => p.second,
        "getMilliseconds" | "getUTCMilliseconds" | "millisecond" => p.milli,
        "daysInMonth" => months(p.year)[p.month + 1] - months(p.year)[p.month],
        _ => return None,
    })
}

/// Only handle fixed-offset intervals. For ambiguous local times the engine
/// must decide which occurrence (or gap normalization) matches the sandbox.
pub(crate) fn boundary(ms: i64, tz: &str, unit: &str, end: bool) -> Option<i64> {
    if matches!(unit, "ms" | "millisecond" | "milliseconds") {
        return Some(ms);
    }
    let east = offset(tz, ms)?;
    let local = ms + east * MINUTE;
    let p = civil(local)?;
    let first = first_day(p.year);
    let (start, duration) = match unit {
        "year" | "years" | "y" => (first * DAY, (first_day(p.year + 1) - first) * DAY),
        "month" | "months" | "M" => {
            let starts = months(p.year);
            (
                (first + starts[p.month]) * DAY,
                (starts[p.month + 1] - starts[p.month]) * DAY,
            )
        }
        // Day.js defaults to the English locale, with Sunday as day zero.
        "week" | "weeks" | "w" => ((local.div_euclid(DAY) - p.weekday as i64) * DAY, 7 * DAY),
        _ => {
            let unit = match unit {
                "day" | "days" | "d" | "date" | "D" => DAY,
                "hour" | "hours" | "h" => 60 * MINUTE,
                "minute" | "minutes" | "m" => MINUTE,
                "second" | "seconds" | "s" => 1000,
                _ => return None,
            };
            (local.div_euclid(unit) * unit, unit)
        }
    };
    let result = start - east * MINUTE + if end { duration - 1 } else { 0 };
    (offset(tz, result)? == east).then_some(result)
}

fn calendar_shift(ms: i64, tz: &str, amount: i64) -> Option<i64> {
    let east = offset(tz, ms)?;
    let local = ms + east * MINUTE;
    let p = civil(local)?;
    let target = (p.year * 12 + p.month as i64).checked_add(amount)?;
    let year = target.div_euclid(12);
    if !(1000..10000).contains(&year) {
        return None;
    }
    let month = target.rem_euclid(12) as usize;
    let starts = months(year);
    let date = p.date.min(starts[month + 1] - starts[month]);
    let result =
        (first_day(year) + starts[month] + date - 1) * DAY + local.rem_euclid(DAY) - east * MINUTE;
    (offset(tz, result)? == east).then_some(result)
}

fn month_difference(a: i64, b: i64, tz: &str) -> Option<f64> {
    let x = civil(a + offset(tz, a)? * MINUTE)?;
    let y = civil(b + offset(tz, b)? * MINUTE)?;
    // Anchor the larger day of month first so Feb 29 to Mar 31 is one month.
    if x.date < y.date {
        return Some(-month_difference(b, a, tz)?);
    }
    let whole = (y.year - x.year) * 12 + y.month as i64 - x.month as i64;
    let anchor = calendar_shift(a, tz, whole)?;
    let adjacent = calendar_shift(a, tz, whole + if b < anchor { -1 } else { 1 })?;
    Some(-(whole as f64 + (b - anchor) as f64 / (adjacent - anchor).abs() as f64))
}

pub(crate) fn diff(a: i64, b: i64, tz: &str, unit: &str) -> Option<f64> {
    let interval = match unit {
        "year" | "years" | "y" => return Some(month_difference(a, b, tz)? / 12.),
        "quarter" | "quarters" | "Q" => return Some(month_difference(a, b, tz)? / 3.),
        "month" | "months" | "M" => return month_difference(a, b, tz),
        "week" | "weeks" | "w" => 7 * DAY,
        "day" | "days" | "d" => DAY,
        "hour" | "hours" | "h" => 60 * MINUTE,
        "minute" | "minutes" | "m" => MINUTE,
        "second" | "seconds" | "s" => 1000,
        "ms" | "millisecond" | "milliseconds" => 1,
        _ => return None,
    };
    if interval >= DAY && offset(tz, a)? != offset(tz, b)? {
        return None;
    }
    Some((a as f64 - b as f64) / interval as f64)
}

pub(crate) fn shift(ms: i64, tz: &str, amount: i64, unit: &str) -> Option<i64> {
    if ms.unsigned_abs() > LIMIT as u64 {
        return None;
    }
    let scale = match unit {
        "month" | "months" | "M" => return calendar_shift(ms, tz, amount),
        "year" | "years" | "y" => return calendar_shift(ms, tz, amount.checked_mul(12)?),
        "ms" | "millisecond" | "milliseconds" => 1,
        "s" | "second" | "seconds" => 1000,
        "m" | "minute" | "minutes" => MINUTE,
        "h" | "hour" | "hours" => 60 * MINUTE,
        "d" | "day" | "days" => DAY,
        "w" | "week" | "weeks" => 7 * DAY,
        _ => return None,
    };
    let delta = scale.checked_mul(amount)?;
    if delta.unsigned_abs() > 9_007_199_254_740_991 {
        return None;
    }
    let result = ms.checked_add(delta)?;
    // Local day/week arithmetic uses calendar units, not elapsed hours.
    if scale >= DAY && offset(tz, ms)? != offset(tz, result)? {
        return None;
    }
    (result.unsigned_abs() <= LIMIT as u64).then_some(result)
}

pub(crate) fn iso(ms: i64) -> Option<String> {
    let p = civil(ms)?;
    Some(format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        p.year,
        p.month + 1,
        p.date,
        p.hour,
        p.minute,
        p.second,
        p.milli
    ))
}

/// Dayjs core tokens with the sandbox's default English locale.
pub(crate) fn format(ms: i64, tz: &str, pattern: Option<&str>) -> Option<String> {
    Pattern::compile(pattern)?.render(ms, tz)
}

// Byte offsets keep literal runs and Unicode tokens in the original pattern.
// The input limit guarantees that offsets fit in u16.
pub(crate) struct Pattern {
    source: String,
    tokens: Vec<(u16, u16, bool)>,
}
impl Pattern {
    pub(crate) fn compile(pattern: Option<&str>) -> Option<Self> {
        let mut s = pattern
            .filter(|s| !s.is_empty())
            .unwrap_or("YYYY-MM-DDTHH:mm:ssZ");
        if s.len() > 4096 {
            return None;
        }
        let source = s.to_owned();
        let mut tokens = Vec::new();
        while !s.is_empty() {
            let offset = source.len() - s.len();
            if let Some(rest) = s.strip_prefix('[') {
                let (literal, tail) = rest.split_once(']')?;
                if literal.is_empty() {
                    return None;
                }
                tokens.push((
                    (offset + 1) as u16,
                    (offset + 1 + literal.len()) as u16,
                    true,
                ));
                s = tail;
                continue;
            }
            let ch = s.chars().next()?;
            let width = match ch {
                'Y' if s.starts_with("YYYY") => 4,
                'Y' if s.starts_with("YY") => 2,
                'S' if s.starts_with("SSS") => 3,
                'M' | 'd' => s.bytes().take(4).take_while(|&b| b == ch as u8).count(),
                'D' | 'H' | 'h' | 'm' | 's' | 'Z' => {
                    if s.as_bytes().get(1) == Some(&(ch as u8)) {
                        2
                    } else {
                        1
                    }
                }
                _ => ch.len_utf8(),
            };
            let (_, tail) = s.split_at(width);
            s = tail;
            tokens.push((offset as u16, (offset + width) as u16, false));
        }
        Some(Self { source, tokens })
    }
    pub(crate) fn render(&self, ms: i64, tz: &str) -> Option<String> {
        if ms.unsigned_abs() > LIMIT as u64 {
            return None;
        }
        let east = offset(tz, ms)?;
        let p = civil(ms + east * MINUTE)?;
        let weekday = [
            "Sunday",
            "Monday",
            "Tuesday",
            "Wednesday",
            "Thursday",
            "Friday",
            "Saturday",
        ][p.weekday];
        let month = [
            "January",
            "February",
            "March",
            "April",
            "May",
            "June",
            "July",
            "August",
            "September",
            "October",
            "November",
            "December",
        ][p.month];
        let mut output = String::with_capacity(self.source.len() + 8);
        for &(start, end, literal) in &self.tokens {
            let token = &self.source[start as usize..end as usize];
            if literal {
                output.push_str(token);
                continue;
            }
            let width = token.len();
            let ch = token.chars().next()?;
            let n = match token {
                "YYYY" => p.year,
                "YY" => p.year % 100,
                "MMMM" => {
                    output.push_str(month);
                    continue;
                }
                "MMM" => {
                    output.push_str(&month[..3]);
                    continue;
                }
                "MM" | "M" => p.month as i64 + 1,
                "DD" | "D" => p.date,
                "dddd" => {
                    output.push_str(weekday);
                    continue;
                }
                "dd" | "ddd" => {
                    output.push_str(&weekday[..width]);
                    continue;
                }
                "d" => p.weekday as i64,
                "HH" | "H" => p.hour,
                "hh" | "h" => (p.hour + 11) % 12 + 1,
                "mm" | "m" => p.minute,
                "ss" | "s" => p.second,
                "SSS" => p.milli,
                "A" | "a" => {
                    output.push_str(match (ch, p.hour < 12) {
                        ('A', true) => "AM",
                        ('A', false) => "PM",
                        (_, true) => "am",
                        _ => "pm",
                    });
                    continue;
                }
                "Z" | "ZZ" => {
                    write!(
                        output,
                        "{}{:02}{}{:02}",
                        if east < 0 { '-' } else { '+' },
                        east.abs() / 60,
                        if width == 1 { ":" } else { "" },
                        east.abs() % 60
                    )
                    .ok()?;
                    continue;
                }
                _ => {
                    output.push_str(token);
                    continue;
                }
            };
            write!(output, "{n:0width$}").ok()?;
        }
        Some(output)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const CN: &str = "Asia/Shanghai";
    const LA: &str = "America/Los_Angeles";

    #[test]
    fn quickjs_wall_time_and_offsets() {
        let ms = 1796054407000;
        for value in [
            "2026-12-01 00:00:07",
            "2026-12-01T00:00:07",
            "2026/12/01 00:00:07",
            "2026-12-01T00:00:07.000+08:00",
            "2026-11-30T16:00:07Z",
            "2026-11-30T08:00:07-0800",
        ] {
            assert_eq!(parse(value, CN, false), Some(ms), "{value}");
            assert_eq!(parse(value, CN, true), Some(ms), "{value}");
        }
        assert_eq!(parse("2026-12-01", CN, false), Some(1796083200000));
        assert_eq!(parse("2026-12-01", CN, true), Some(ms - 7000));
        assert_eq!(parse("2026-12-01 00:00:07.12", CN, true), Some(ms + 12));
        assert_eq!(parse("2026-12-01 00:00:07.12", CN, false), Some(ms + 120));
        assert_eq!(number(ms, CN, "unix"), Some(1796054407));
        assert_eq!(number(ms, CN, "getMonth"), Some(11));
        assert_eq!(number(ms, CN, "getDay"), Some(2));
        assert_eq!(number(ms, CN, "getUTCDate"), Some(30));
        assert_eq!(number(ms, CN, "getTimezoneOffset"), Some(-480));
        assert_eq!(iso(ms).as_deref(), Some("2026-11-30T16:00:07.000Z"));
        assert_eq!(
            format(ms, CN, None).as_deref(),
            Some("2026-12-01T00:00:07+08:00")
        );
        assert_eq!(
            format(
                ms,
                CN,
                Some("YY年MM月DD日 [UTC]ZZ MMMM dddd hh:mm:ss.SSS A")
            )
            .as_deref(),
            Some("26年12月01日 UTC+0800 December Tuesday 12:00:07.000 AM")
        );
    }

    #[test]
    fn strict_fallback_and_date_clipping() {
        for input in [
            "",
            "bad",
            "2026-02-29",
            "1900-02-29",
            "2026-04-31",
            "2026-12-01T22:00:61Z",
            "2026-12-01 10:30:01+80:00",
            "2026-12-01 09:02X",
            "2026-12-01T23:00:00.",
        ] {
            assert_eq!(parse(input, CN, false), None);
        }
        assert_eq!(parse("1990-04-20 00:00:00", CN, false), None);
        assert_eq!(parse("2026-03-08 02:30:00", LA, false), None);
        assert_eq!(parse("1969-12-31T23:59:59.999Z", LA, false), Some(-1));
        assert_eq!(iso(-1).as_deref(), Some("1969-12-31T23:59:59.999Z"));
        assert_eq!(number(-1, LA, "unix"), Some(-1));
        assert_eq!(number(-1, LA, "getHours"), None);
        assert_eq!(number(-1, LA, "getUTCHours"), Some(23));
        assert_eq!(time_clip(-1.9), Some(-1));
        assert_eq!(time_clip(f64::NAN), None);
        assert_eq!(time_clip(8.65e15), None);
        assert_eq!(shift(0, LA, 1, "day"), None);
        assert_eq!(shift(0, "UTC", -1, "day"), Some(-DAY));
        assert_eq!(shift(0, LA, 1, "hour"), Some(3600000));
        assert_eq!(shift(0, LA, i64::MAX, "seconds"), None);
    }

    #[test]
    fn gregorian_cycle() {
        let mut next = parse("1801-01-01", "UTC", false).unwrap();
        for year in 1801..=2200 {
            for month in 1..=12 {
                let start = format!("{year:04}-{month:02}-01");
                assert_eq!(parse(&start, "UTC", false), Some(next));
                assert_eq!(format(next, "UTC", Some("YYYY-MM-DD")), Some(start));
                next += number(next, "UTC", "daysInMonth").unwrap() * DAY;
            }
        }
        assert_eq!(iso(next).as_deref(), Some("2201-01-01T00:00:00.000Z"))
    }
}
