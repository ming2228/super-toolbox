use super::{Hits, PAGE};
use regex::{Captures, Regex};
use serde_json::{json, Value};
use std::path::PathBuf;
use time::Date;

const LIMIT: usize = 10;
const DATE: &str = r"([0-9]{4})([-/])([0-9]{2})([-/])([0-9]{2})";
const INVALID: &str = "请输入有效的日期或时间（精确到分钟）";

pub(super) struct Window {
    pattern: Regex,
    target: i64,
    radius: Option<u64>,
}

pub(super) struct Candidate {
    number: usize,
    date_only: bool,
    distance: u64,
    timestamp: String,
}

fn millis(parts: &Captures<'_>) -> Option<i64> {
    if parts[2] != parts[4] {
        return None;
    }
    let date = Date::from_calendar_date(
        parts[1].parse().ok()?,
        parts[3].parse::<u8>().ok()?.try_into().ok()?,
        parts[5].parse().ok()?,
    )
    .ok()?;
    let field = |i| {
        parts
            .get(i)
            .map_or(0, |s| s.as_str().parse::<u8>().unwrap())
    };
    let fraction = parts.get(9).map_or("", |s| s.as_str());
    let n = fraction.len().min(3);
    let ms = fraction[..n].parse::<u16>().unwrap_or(0) * 10u16.pow(3 - n as u32);
    let time = date.with_hms_milli(field(6), field(7), field(8), ms).ok()?;
    Some((time.assume_utc().unix_timestamp_nanos() / 1_000_000) as i64)
}

fn boundary(byte: Option<&u8>) -> bool {
    !matches!(byte, Some(b'0'..=b'9' | b'/' | b'-'))
}

impl Window {
    pub(super) fn new(request: &Value) -> Result<Self, String> {
        let input = request["input"].as_str().ok_or(INVALID)?.trim();
        let pattern = Regex::new(&format!(r"^{DATE}(?: ([0-9]{{2}}):([0-9]{{2}}))?$")).unwrap();
        let parts = pattern.captures(input).ok_or(INVALID)?;
        let target = millis(&parts).ok_or(INVALID)?;
        let radius = if parts.get(6).is_none() {
            None
        } else {
            let minutes = match request.get("rangeMinutes") {
                None => 5,
                Some(v) => v
                    .as_u64()
                    .filter(|&n| n <= 9_007_199_254_740_991)
                    .ok_or("时间范围须为非负整数分钟")?,
            };
            Some(minutes.saturating_mul(60_000))
        };
        let suffix = r"(?:[ T]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:[.,]([0-9]+))?)?)?";
        Ok(Self {
            target,
            radius,
            pattern: Regex::new(&format!("{DATE}{suffix}")).unwrap(),
        })
    }

    pub(super) fn date_only(&self) -> bool {
        self.radius.is_none()
    }

    pub(super) fn closest(&self, line: &str, number: usize) -> Option<Candidate> {
        let mut best = None;
        for parts in self.pattern.captures_iter(line) {
            let whole = parts.get(0).unwrap();
            if !boundary(line.as_bytes().get(whole.start().wrapping_sub(1)))
                || !boundary(line.as_bytes().get(whole.end()))
            {
                continue;
            }
            let Some(value) = millis(&parts) else {
                continue;
            };
            let distance = match self.radius {
                Some(radius) if parts.get(6).is_some() && value.abs_diff(self.target) <= radius => {
                    value.abs_diff(self.target)
                }
                None if (self.target..self.target + 86_400_000).contains(&value) => 0,
                _ => continue,
            };
            if best.is_none_or(|(previous, _)| distance < previous) {
                best = Some((distance, whole.as_str()));
                if distance == 0 {
                    break;
                }
            }
        }
        best.map(|(distance, stamp)| Candidate {
            distance,
            number,
            date_only: self.date_only(),
            timestamp: stamp.to_owned(),
        })
    }
}

pub(super) fn insert(rows: &mut Vec<Candidate>, candidate: Candidate) {
    // Blocks are merged in line order. A long line can split a page between workers.
    if candidate.date_only
        && rows
            .last()
            .is_some_and(|row| row.number.div_ceil(PAGE) == candidate.number.div_ceil(PAGE))
    {
        return;
    }
    let pos = rows
        .partition_point(|row| (row.distance, row.number) < (candidate.distance, candidate.number));
    if pos < LIMIT {
        rows.insert(pos, candidate);
        rows.truncate(LIMIT);
    }
}

pub(super) fn rank(files: &[(usize, PathBuf)], results: Vec<Hits>) -> Value {
    let mut rows = Vec::new();
    for ((id, _), hits) in files.iter().zip(results) {
        for (rank, row) in hits.candidates.into_iter().enumerate() {
            rows.push((row.distance, rank, *id, row));
        }
    }
    rows.sort_unstable_by_key(|&(distance, rank, id, _)| (distance, rank, id));
    Value::Array(rows.into_iter().take(LIMIT).map(|(distance,_,id,row)|json!({
        "fileId":id,"page":row.number.div_ceil(PAGE),"number":row.number,"timestamp":row.timestamp,"distance":distance
    })).collect())
}
