//! Vertical RGBA stitching. Match against the last accepted viewport, never a
//! section of the composite (its sticky header and side panels may differ).
use std::ops::Range;

const BAR_WIDTH: usize = 24;
const MAX_PIXELS: usize = 48_000_000;
const NO_MATCH: &str = "未找到可靠重叠区域，已保留上次拼接结果";
const TOO_LARGE: &str = "图片过大，请分段截图";

pub struct Stitch {
    width: usize,
    rows: usize,
    previous: Vec<u8>,
    output: Vec<u8>,
    // Unused bytes before the image and the last viewport's row in that image.
    head: usize,
    cursor: usize,
    fixed_edges: [usize; 2],
    thumb: [bool; BAR_WIDTH],
}

impl Stitch {
    pub fn new(width: u32, height: u32, first: Vec<u8>) -> Self {
        Self {
            width: width as usize,
            rows: height as usize,
            previous: Vec::new(),
            output: first,
            head: 0,
            cursor: 0,
            fixed_edges: [usize::MAX; 2],
            thumb: [false; BAR_WIDTH],
        }
    }

    pub fn height(&self) -> u32 {
        (self.pixels().len() / 4 / self.width.max(1)) as u32
    }

    pub fn pixels(&self) -> &[u8] {
        &self.output[self.head..]
    }

    #[cfg(test)]
    pub fn push(&mut self, next: &[u8]) -> Result<u32, String> {
        self.advance(next, None).map(|delta| delta as u32)
    }

    /// A queued frame may still be moving against the latest wheel direction.
    /// Return the actual viewport displacement, even inside the captured range.
    pub fn push_directed(&mut self, next: &[u8], direction: i32) -> Result<i32, String> {
        self.advance(next, Some(direction))
    }

    fn advance(&mut self, next: &[u8], direction: Option<i32>) -> Result<i32, String> {
        let (w, h) = (self.width, self.rows);
        if !fits(w, h)
            || next.len() != w * h * 4
            || (self.previous.is_empty() && self.output.len() != next.len())
        {
            return Err("截图尺寸异常".into());
        }
        let before = if self.previous.is_empty() {
            &self.output
        } else {
            &self.previous
        };
        if before == next {
            return Ok(0);
        }
        let (up, shift, seam) = overlap(before, next, w, h, direction).ok_or(NO_MATCH)?;

        let height = self.height() as usize;
        let (cursor, added, delta) = if up {
            (
                self.cursor.saturating_sub(shift),
                shift.saturating_sub(self.cursor),
                -(shift as i32),
            )
        } else {
            let cursor = self.cursor + shift;
            (cursor, (cursor + h).saturating_sub(height), shift as i32)
        };
        let new_height = height + added;
        if !fits(w, new_height) {
            return Err(TOO_LARGE.into());
        }
        if self.previous.is_empty() {
            self.previous
                .try_reserve_exact(next.len())
                .map_err(|_| TOO_LARGE)?;
            self.previous.extend_from_slice(&self.output);
        }
        if added > 0 {
            let stride = w * 4;
            self.grow(added * stride, up)?;
            // The ordered pair always spans h + shift rows. Its overlap may
            // already be partly inside the image after reversing direction.
            let start = if up { 0 } else { self.cursor };
            let base = self.head + start * stride;
            let pair = &mut self.output[base..base + (h + shift) * stride];
            let cut = (shift + seam) * stride;
            let (upper, lower) = if up {
                pair[..cut].copy_from_slice(&next[..cut]);
                (next, &self.previous[..])
            } else {
                pair[cut..].copy_from_slice(&next[seam * stride..]);
                (&self.previous[..], next)
            };
            extend_panels(
                upper,
                lower,
                pair,
                stride,
                start,
                new_height - h,
                &mut self.fixed_edges,
            );
            clean_scrollbar(upper, lower, pair, stride, shift, &mut self.thumb);
        }
        self.cursor = cursor;
        self.previous.copy_from_slice(next);
        Ok(delta)
    }

    // Make room in chunks at either end. Prepending a few rows should not
    // require moving the entire long image on every captured frame.
    fn grow(&mut self, extra: usize, up: bool) -> Result<(), String> {
        let limit = MAX_PIXELS * 4;
        let len = self.output.len();
        let needed = if up {
            extra.saturating_sub(self.head)
        } else {
            extra
        };
        if needed > 0 {
            let chunk = needed.max(4 << 20).min(limit - len);
            if up || self.output.capacity() - len < needed {
                self.output
                    .try_reserve_exact(chunk)
                    .map_err(|_| TOO_LARGE)?;
            }
            if up {
                self.output.resize(len + chunk, 0);
                self.output.copy_within(self.head..len, self.head + chunk);
                self.head += chunk;
            } else {
                if len + extra > limit {
                    self.output.copy_within(self.head.., 0);
                    self.output.truncate(len - self.head);
                    self.head = 0;
                }
                self.output.resize(self.output.len() + extra, 0);
            }
        }
        if up {
            self.head -= extra;
        }
        Ok(())
    }
}

fn fits(width: usize, height: usize) -> bool {
    (1..=32760).contains(&width) && (1..=32760).contains(&height) && width * height <= MAX_PIXELS
}

fn distance(a: &[u8], b: &[u8]) -> u16 {
    (0..3).map(|i| a[i].abs_diff(b[i]) as u16).sum()
}

// Every changed row gets a vote, even on sparse pages. Keep the offset
// search bounded to about 160 rows x 12 pixels per candidate at any resolution.
fn overlap(
    a: &[u8],
    b: &[u8],
    w: usize,
    h: usize,
    direction: Option<i32>,
) -> Option<(bool, usize, usize)> {
    let stride = w * 4;
    let edge = (w / 16).min(24);
    let mut changed = Vec::new();
    let mut columns = Vec::new();
    for y in 0..h {
        columns.clear();
        for x in (edge..w - edge).step_by((w / 160).max(1)) {
            let i = y * stride + x * 4;
            if distance(&a[i..], &b[i..]) >= 3 {
                columns.push(i);
            }
        }
        if !columns.is_empty() {
            let mut samples = [0; 12];
            let n = columns.len().min(samples.len());
            for i in 0..n {
                samples[i] = columns[i * columns.len() / n];
            }
            changed.push((y, samples, n));
        }
    }
    let top = changed.first()?.0;
    let bottom = changed.last()?.0 + 1;
    let span = bottom - top;
    let minimum = (span / 8).max(8);
    let step = changed.len().div_ceil(160);
    let mut best = (false, 0);
    let mut quality = 0.0;
    let mut runner_up = 0.0_f64;
    let prefer_up = direction.is_some_and(|d| d < 0);
    for up in [prefer_up, !prefer_up] {
        let (a, b) = if up { (b, a) } else { (a, b) };
        for shift in 1..=span.saturating_sub(minimum) {
            let offset = shift * stride;
            let mut votes = 0;
            let mut error = 0.0;
            // Check both directions so disappearing text on white does not give
            // arbitrary offsets a perfect score when it scrolls past the top.
            for &(y, ref samples, n) in changed.iter().step_by(step) {
                if y + shift < bottom {
                    let mut total = 0;
                    for &i in &samples[..n] {
                        total += distance(&a[i + offset..], &b[i..]).min(30);
                    }
                    error += total as f64 / (30 * n) as f64;
                    votes += 1;
                }
                if y >= top + shift {
                    let mut total = 0;
                    for &i in &samples[..n] {
                        total += distance(&b[i - offset..], &a[i..]).min(30);
                    }
                    error += total as f64 / (30 * n) as f64;
                    votes += 1;
                }
            }
            if votes < 10 {
                continue;
            }
            let score = 1.0 - error / votes as f64;
            if score > quality {
                runner_up = quality;
                quality = score;
                best = (up, shift);
            } else {
                runner_up = runner_up.max(score);
            }
        }
        // Even a perfect match can be tied in the opposite direction when
        // a delayed frame arrives just after a reversal.
        if direction.is_none() {
            break;
        }
    }
    // An equally plausible second offset (periodic stripes, repeated list
    // items) is unsafe to append. Keep the accepted frame for the next retry.
    let (up, shift) = best;
    (quality >= 0.75 && quality - runner_up > 0.001).then_some((
        up,
        shift,
        (top + bottom - shift) / 2,
    ))
}

// Preserve fixed sidebars by extending an existing blank line, instead of
// duplicating icons or text each time the seam passes through them.
fn extend_panels(
    a: &[u8],
    b: &[u8],
    out: &mut [u8],
    stride: usize,
    start: usize,
    added: usize,
    fixed: &mut [usize; 2],
) {
    // Never expand a static band: a narrow paragraph can follow a full-width
    // image that is still present in the preceding overlap.
    let mut left = fixed[0].min(stride);
    let mut right = stride - fixed[1].min(stride);
    for (old, new) in a.chunks_exact(stride).zip(b.chunks_exact(stride)) {
        if let Some(i) = old[..left].iter().zip(new).position(|(x, y)| x != y) {
            left = i / 4 * 4;
        }
        if let Some(i) = old[right..]
            .iter()
            .zip(&new[right..])
            .rposition(|(x, y)| x != y)
        {
            right += (i / 4 + 1) * 4;
        }
    }
    *fixed = [left, stride - right];
    let h = b.len() / stride;
    let row = |y: usize, band: Range<usize>| &b[y * stride + band.start..y * stride + band.end];
    for band in [0..left, right..stride] {
        if band.len() < 4 * 8 {
            continue;
        }
        let mut run = 0;
        let mut longest = 0;
        let mut seam = 0;
        for y in 1..h {
            if row(y, band.clone()) == row(y - 1, band.clone()) {
                run += 1;
                if run > longest {
                    longest = run;
                    seam = y;
                }
            } else {
                run = 0;
            }
        }
        if longest < 3 {
            continue;
        }
        for y in 0..out.len() / stride {
            let absolute = start + y;
            let src = if absolute < seam {
                absolute
            } else {
                absolute.saturating_sub(added).max(seam)
            };
            out[y * stride + band.start..y * stride + band.end]
                .copy_from_slice(row(src, band.clone()));
        }
    }
}

// Only erase a moving thumb on a uniform neutral track. Never crop pixels
// from the selection or infer a scrollbar from a stationary right margin.
fn clean_scrollbar(
    a: &[u8],
    b: &[u8],
    out: &mut [u8],
    stride: usize,
    shift: usize,
    detected: &mut [bool; BAR_WIDTH],
) {
    let h = a.len() / stride;
    for (col, known) in detected.iter_mut().take(stride / 48).enumerate() {
        let x = stride - 4 * (col + 1);
        let previously_detected = std::mem::take(known);
        let pixel = |data: &[u8], y: usize| -> [u8; 4] {
            let i = y * stride + x;
            data[i..i + 4].try_into().unwrap()
        };
        let neutral = |p: [u8; 4]| p[0].abs_diff(p[1]) <= 4 && p[1].abs_diff(p[2]) <= 4;
        let track = pixel(b, 0);
        if !neutral(track) || pixel(a, h - 1) != track {
            continue;
        }
        let thumb = |data: &[u8]| {
            let start = (0..h).find(|&y| pixel(data, y) != track)?;
            let end = (start..h).find(|&y| pixel(data, y) == track).unwrap_or(h);
            let color = pixel(data, (start + end) / 2);
            ((10..=h * 4 / 5).contains(&(end - start))
                && neutral(color)
                && distance(&color, &track) > 36
                && (start + 2..end - 2).all(|y| pixel(data, y) == color)
                && (end..h).all(|y| pixel(data, y) == track))
            .then_some(start..end)
        };
        if let (Some(old), Some(new)) = (thumb(a), thumb(b)) {
            if ((old.start < new.start && new.start - old.start <= shift)
                || (previously_detected && old.start == new.start))
                && old.len().abs_diff(new.len()) <= 1
            {
                *known = true;
                for y in old.start..new.end + shift {
                    let i = y * stride + x;
                    out[i..i + 4].copy_from_slice(&track);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const W: usize = 156;
    const H: usize = 241;
    const STRIDE: usize = W * 4;

    fn page(offset: usize, h: usize) -> Vec<u8> {
        let mut data = vec![0; h * STRIDE];
        for y in 0..h {
            let row = if y < 30 {
                y
            } else if y >= h - 25 {
                y + H - h
            } else {
                y + offset
            };
            if row % 18 >= 10 {
                continue;
            }
            for x in 22..113 {
                let i = y * STRIDE + x * 4;
                data[i..i + 4].copy_from_slice(&[
                    (row * 101 + x * 31) as u8,
                    (row * 37 + x) as u8,
                    ((row * row * 7 + x) % 251) as u8,
                    255,
                ]);
            }
        }
        data
    }

    #[test]
    fn sparse_content_with_fixed_header_and_footer() {
        let mut s = Stitch::new(W as u32, H as u32, page(0, H));
        let mut offset = 0;
        for delta in [1, 1, 3, 2, 21, 84, 135, 1, 19] {
            offset += delta;
            assert_eq!(s.push(&page(offset, H)), Ok(delta as u32));
            assert_eq!(s.height(), (H + offset) as u32);
            assert!(s.pixels() == page(0, H + offset));
        }
    }

    #[test]
    fn revisits_report_motion_and_only_new_extremes_grow_the_image() {
        let (mut offset, mut top, mut bottom) = (180, 180, 180);
        let mut s = Stitch::new(W as u32, H as u32, page(offset, H));
        for next in [
            150, 151, 180, 159, 220, 185, 110, 90, 89, 90, 219, 220, 221, 221, 100, 1,
        ] {
            let delta = next as i32 - offset as i32;
            assert_eq!(s.push_directed(&page(next, H), delta.signum()), Ok(delta));
            offset = next;
            top = top.min(next);
            bottom = bottom.max(next);
            let height = H + bottom - top;
            assert_eq!(s.height(), height as u32);
            assert!(s.pixels() == page(top, height), "offset {next}");
        }
    }

    #[test]
    fn late_frames_follow_actual_motion_and_rejected_frames_leave_position_intact() {
        let mut s = Stitch::new(W as u32, H as u32, page(90, H));
        assert_eq!(s.push_directed(&page(125, H), -1), Ok(35));
        assert_eq!(s.push_directed(&page(100, H), 1), Ok(-25));
        for frame in [&page(400, H), &vec![0; 12]] {
            assert!(s.push_directed(frame, -1).is_err());
            assert!(s.pixels() == page(90, H + 35));
        }
        assert_eq!(s.push_directed(&page(80, H), -1), Ok(-20));
        assert!(s.pixels() == page(80, H + 45));
    }

    #[test]
    fn exact_motion_beats_a_similar_list_item_in_the_hinted_direction() {
        let list = |offset: usize| {
            (offset..offset + 100)
                .flat_map(|y| {
                    let mut row = [((y % 60) * 41) as u8; 12 * 4];
                    row[..4].fill(y as u8);
                    row
                })
                .collect()
        };
        let mut s = Stitch::new(12, 100, list(0));
        assert_eq!(s.push_directed(&list(7), -1), Ok(7));
        assert_eq!(s.push_directed(&list(0), 1), Ok(-7));
        assert_eq!(s.height(), 107);
    }

    #[test]
    fn identical_invalid_reverse_or_missing_frames_do_not_advance() {
        let first = page(25, H);
        let mut s = Stitch::new(W as u32, H as u32, first.clone());
        assert_eq!(s.push(&first), Ok(0));
        let mut cursor = first.clone();
        cursor[300] ^= 128;
        for frame in [&cursor, &page(0, H), &page(270, H), &vec![0; 12]] {
            assert!(s.push(frame).is_err());
            assert!(s.pixels() == first);
        }
        assert_eq!(s.push(&page(28, H)), Ok(3));
    }

    #[test]
    fn gradients_need_pixel_precision() {
        let gradient = |offset: u8| (0..180).flat_map(|y| [y + offset; 12 * 4]).collect();
        let mut s = Stitch::new(12, 180, gradient(0));
        assert_eq!(s.push(&gradient(1)), Ok(1));
        assert_eq!(s.push(&gradient(41)), Ok(40));
    }

    #[test]
    fn opposite_perfect_matches_after_reversal_are_ambiguous() {
        let rows = |offset: usize| {
            (0..100)
                .flat_map(|y| {
                    let v = (3 * ((y + offset) % 80)) as u8;
                    [v, v, v, 255].repeat(12)
                })
                .collect::<Vec<_>>()
        };
        let mut s = Stitch::new(12, 100, rows(0));
        assert!(s.push_directed(&rows(10), -1).is_err());
        assert_eq!(s.pixels(), rows(0));
    }

    #[test]
    fn ambiguous_periodic_rows_are_not_appended() {
        let rows = |offset| {
            (0..180)
                .flat_map(|y| [((y + offset) % 12 * 20) as u8; 12 * 4])
                .collect()
        };
        let mut s = Stitch::new(12, 180, rows(0));
        assert!(s.push(&rows(3)).is_err());
        assert_eq!(s.height(), 180);
    }

    #[test]
    fn fixed_sidebar_icons_are_preserved_once() {
        let frame = |offset, h| {
            let mut data = page(offset, h);
            for y in [14, 75, h - 15] {
                data[y * STRIDE..y * STRIDE + 20].fill(90);
            }
            data
        };
        let mut s = Stitch::new(W as u32, H as u32, frame(0, H));
        for i in 1..=12 {
            assert_eq!(s.push(&frame(i * 30, H)), Ok(30));
            assert!(s.pixels() == frame(0, H + i * 30));
        }
        let mut s = Stitch::new(W as u32, H as u32, frame(360, H));
        for i in 1..=12 {
            let top = 360 - i * 30;
            assert_eq!(s.push_directed(&frame(top, H), -1), Ok(-30));
            assert!(s.pixels() == frame(top, H + i * 30));
        }
    }

    #[test]
    fn narrow_text_below_a_wider_image_does_not_overwrite_it() {
        let frame = |offset: usize, h| {
            let mut data = page(offset, h);
            for y in 30..h - 25 {
                if (40..70).contains(&(offset + y)) {
                    data[y * STRIDE..y * STRIDE + 22 * 4].fill(120);
                }
            }
            data
        };
        let mut s = Stitch::new(W as u32, H as u32, frame(0, H));
        for (offset, delta) in [(50, 50), (60, 10), (65, 5)] {
            assert_eq!(s.push(&frame(offset, H)), Ok(delta));
            assert!(s.pixels() == frame(0, H + offset));
        }
    }

    #[test]
    fn moving_thumb_is_removed_without_cropping() {
        let frame = |offset, start: usize| {
            let mut data = page(offset, H);
            for y in start..start + 40 {
                data[(y + 1) * STRIDE - 24..(y + 1) * STRIDE - 4].fill(100);
            }
            data
        };
        let mut s = Stitch::new(W as u32, H as u32, frame(0, 20));
        assert_eq!(s.push(&frame(30, 26)), Ok(30));
        assert!(s.pixels() == page(0, H + 30));
        assert_eq!(s.push(&frame(31, 26)), Ok(1));
        assert!(s.pixels() == page(0, H + 31));

        let mut s = Stitch::new(W as u32, H as u32, frame(60, 32));
        assert_eq!(s.push_directed(&frame(30, 26), -1), Ok(-30));
        assert!(s.pixels() == page(30, H + 30));
        assert_eq!(s.push_directed(&frame(29, 26), -1), Ok(-1));
        assert_eq!(s.push_directed(&frame(40, 28), 1), Ok(11));
        assert_eq!(s.push_directed(&frame(0, 20), -1), Ok(-40));
        assert!(s.pixels() == page(0, H + 60));
    }

    #[test]
    fn size_limits_are_inclusive() {
        assert!(fits(32760, 1));
        assert!(fits(3000, 16000));
        assert!(!fits(1, 32761));
        assert!(!fits(3000, 16001));

        let mut first = vec![0; 32760 * 4];
        for y in 10..30 {
            first[y * 4..y * 4 + 4].fill((y * 7) as u8);
        }
        let mut next = first.clone();
        next.rotate_left(4);
        let mut s = Stitch::new(1, 32760, first.clone());
        assert_eq!(s.push(&next), Err(TOO_LARGE.into()));
        next.rotate_right(8);
        assert_eq!(s.push_directed(&next, -1), Err(TOO_LARGE.into()));
        assert_eq!(s.pixels(), first);
    }
}
