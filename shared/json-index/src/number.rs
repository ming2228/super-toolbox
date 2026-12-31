// JSON syntax is validated by the caller. Keep the significant digits instead
// of expanding exponents or converting the original value to a double.
use std::cmp::Ordering;
#[derive(Debug, Eq, PartialEq)]
pub struct Decimal {
    sign: i8,
    power: i64,
    digits: Box<str>,
}
impl Decimal {
    pub fn cmp_integer(&self, value: i64) -> Ordering {
        let sign = value.signum() as i8;
        let order = self.sign.cmp(&sign);
        if !order.is_eq() || sign == 0 {
            return order;
        }
        let mut n = value.unsigned_abs();
        let power = n.ilog10() as i64 + 1;
        let order = self.power.cmp(&power).then_with(|| {
            let mut buf = [0; 19];
            for digit in buf[..power as usize].iter_mut().rev() {
                *digit = b'0' + (n % 10) as u8;
                n /= 10;
            }
            let mut len = power as usize;
            while buf[len - 1] == b'0' {
                len -= 1;
            }
            self.digits.as_bytes().cmp(&buf[..len])
        });
        if sign < 0 {
            order.reverse()
        } else {
            order
        }
    }

    pub fn parse(s: &str) -> Result<Self, String> {
        let (negative, s) = s.strip_prefix('-').map_or((false, s), |x| (true, x));
        let (mantissa, exp) = s.split_once(['e', 'E']).unwrap_or((s, "0"));
        let (before, after) = mantissa.split_once('.').unwrap_or((mantissa, ""));
        let digits = format!("{before}{after}");
        let nonzero = digits.trim_start_matches('0');
        if nonzero.is_empty() {
            return Ok(Self {
                sign: 0,
                power: 0,
                digits: "".into(),
            });
        }
        let power = exp
            .parse::<i64>()
            .ok()
            .and_then(|e| e.checked_add(nonzero.len() as i64 - after.len() as i64))
            .ok_or("numeric exponent outside index range")?;
        Ok(Self {
            sign: if negative { -1 } else { 1 },
            power,
            digits: nonzero.trim_end_matches('0').into(),
        })
    }
}
impl Ord for Decimal {
    fn cmp(&self, other: &Self) -> Ordering {
        self.sign.cmp(&other.sign).then_with(|| {
            let c = self
                .power
                .cmp(&other.power)
                .then_with(|| self.digits.cmp(&other.digits));
            if self.sign < 0 {
                c.reverse()
            } else {
                c
            }
        })
    }
}
impl PartialOrd for Decimal {
    fn partial_cmp(&self, b: &Self) -> Option<Ordering> {
        Some(self.cmp(b))
    }
}
#[test]
fn precise() {
    let d = |s| Decimal::parse(s).unwrap();
    assert!(d("9007199254740993") > d("9007199254740992"));
    assert!(d("1.000000000000000000001") > d("1.00000000000000000000099"));
    assert!(d("-1e700") < d("-99.9"));
    assert_eq!(d("-0.00"), d("0"));
    assert_eq!(d("12.340"), d("1234e-2"));
}
