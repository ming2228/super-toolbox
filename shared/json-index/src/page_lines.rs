//! Measure already validated source members for the editor's page index.
//! Like jsonPages.ts, include one line per member, one per nested comma
//! and two for each nonempty nested container. Root delimiters are absent.
use super::Spans;

pub(super) fn source_window(spans: &Spans, first: usize, out: &mut Vec<[u32; 3]>) -> usize {
    out.clear();
    let end = first.saturating_add(8192).min(spans.len());
    out.extend((first..end).map(|i| spans.get(i).unwrap()));
    out.len()
}

// A quote or escape is the first special lane, even when a borrow also
// marks a later byte. Unicode escapes need no decoding for line counts.
#[inline]
fn after_quote(mut input: &[u8]) -> Option<&[u8]> {
    const ONES: u64 = 0x0101010101010101;
    const HIGH: u64 = ONES * 0x80;
    loop {
        if let Some(word) = input.first_chunk::<8>() {
            let w = u64::from_le_bytes(*word);
            let q = w ^ (ONES * b'"' as u64);
            let e = w ^ (ONES * b'\\' as u64);
            let flags = ((q.wrapping_sub(ONES) & !q) | (e.wrapping_sub(ONES) & !e)) & HIGH;
            input = &input[(flags.trailing_zeros() / 8) as usize..];
            if flags == 0 {
                continue;
            }
        }
        match input.first()? {
            b'"' => return Some(&input[1..]),
            b'\\' => input = input.get(2..)?,
            0..=31 => return None,
            _ => input = &input[1..],
        }
    }
}

fn member_lines(mut input: &[u8], stack: &mut [u8; 999]) -> Option<u32> {
    if input.len() > 1 << 20 {
        return None;
    }
    // The omitted root occupies one of the editor's 1000 nesting levels.
    let mut depth = 0;
    let mut empty = true;
    let mut count = 1;
    while let Some((&c, rest)) = input.split_first() {
        input = rest;
        match c {
            b'"' => input = after_quote(input)?,
            b'[' | b'{' => {
                *stack.get_mut(depth)? = c + 2;
                depth += 1;
                empty = true;
                continue;
            }
            b']' | b'}' => {
                if depth == 0 || stack[depth - 1] != c {
                    return None;
                }
                depth -= 1;
                if !empty {
                    count += 2;
                }
            }
            b',' if depth == 0 => return None,
            b',' => count += 1,
            b' ' | b'\t' | b'\r' | b'\n' => continue,
            _ => {}
        }
        empty = false;
    }
    (depth == 0 && !empty).then_some(count)
}

// The little-endian header contains (start, length) pairs relative to
// the payload. Gaps may contain unselected rows, commas, or whitespace.
pub(super) fn measure(input: &[u8], count: usize, out: &mut Vec<u32>) -> Option<()> {
    out.clear();
    if count == 0 {
        return None;
    }
    let (header, payload) = input.split_at_checked(count.checked_mul(8)?)?;
    let mut stack = [0u8; 999];
    for pair in header.chunks_exact(8) {
        let start = u32::from_le_bytes(pair[..4].try_into().ok()?) as usize;
        let len = u32::from_le_bytes(pair[4..].try_into().ok()?) as usize;
        out.push(member_lines(
            payload.get(start..start.checked_add(len)?)?,
            &mut stack,
        )?);
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(input: &[u8]) -> Option<u32> {
        member_lines(input, &mut [0; 999])
    }

    #[test]
    fn source_order_crosses_blocks_and_handles_short_tail() {
        let spans: Spans = (0..9000).map(|i| [3 * i, 3 * i, 3 * i + 2]).collect();
        let mut out = Vec::new();
        assert_eq!(source_window(&spans, 1, &mut out), 8192);
        assert_eq!(out[8191], [24576, 24576, 24578]);
        assert_eq!(source_window(&spans, 8193, &mut out), 807);
        assert_eq!(source_window(&spans, usize::MAX, &mut out), 0);
    }

    #[test]
    fn page_lines_include_keys_but_not_escaped_delimiters() {
        for n in 0..16 {
            let text = format!(
                r#""{}水\",}}]": [{{}}, [ ], {{"a":"\\\",]","b":"\u005d"}}]"#,
                "x".repeat(n)
            );
            assert_eq!(lines(text.as_bytes()), Some(8));
        }
        assert_eq!(lines(br#"{"a":[],"b":[[{}]]}"#), Some(8));
        assert_eq!(lines(b"[ ]"), Some(1));
        assert_eq!(lines(b"false"), Some(1));
        assert_eq!(lines(b"[],"), None);
        assert_eq!(lines(b"\"no close"), None);
        assert_eq!(lines(&vec![b'0'; (1 << 20) + 1]), None);
        for n in [999, 1000] {
            let deep = "[".repeat(n) + &"]".repeat(n);
            assert_eq!(lines(deep.as_bytes()), (n == 999).then_some(1997));
        }
    }

    #[test]
    fn measures_only_selected_spans_or_declines_bad_offsets() {
        let mut input = Vec::new();
        for word in [1u32, 1, 6, 5] {
            input.extend(word.to_le_bytes());
        }
        input.extend(b"[1,2, [3,4]]");
        let mut out = Vec::new();
        measure(&input, 2, &mut out).unwrap();
        assert_eq!(out, [1, 4]);
        assert!(measure(&input, usize::MAX, &mut out).is_none());
        input[8..12].fill(255);
        assert!(measure(&input, 2, &mut out).is_none());
    }
}
