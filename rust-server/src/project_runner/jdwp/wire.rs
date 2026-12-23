// JDWP is a full duplex protocol. JVM events can precede a command's reply,
// including VMStart before the reply that tells us how wide its IDs are.
use super::Result;
use std::{
    collections::VecDeque,
    io::{self, Read, Write},
    net::TcpStream,
    time::Duration,
};

pub(super) trait Encode {
    fn int(&mut self, n: i32);
    fn id(&mut self, n: u64, size: usize);
    fn string(&mut self, s: &str);
}
impl Encode for Vec<u8> {
    fn int(&mut self, n: i32) {
        self.extend(n.to_be_bytes())
    }
    fn id(&mut self, n: u64, size: usize) {
        self.extend(&n.to_be_bytes()[8 - size..])
    }
    fn string(&mut self, s: &str) {
        self.int(s.len() as i32);
        self.extend(s.as_bytes())
    }
}

pub(super) struct Reply(Vec<u8>, usize);
impl Reply {
    fn take(&mut self, size: usize) -> Result<&[u8]> {
        let start = self.1;
        self.1 = start.checked_add(size).ok_or("JDWP 长度溢出")?;
        self.0
            .get(start..self.1)
            .ok_or_else(|| "JDWP 数据不完整".into())
    }
    pub fn byte(&mut self) -> Result<u8> {
        Ok(self.take(1)?[0])
    }
    pub fn int(&mut self) -> Result<i32> {
        Ok(self.id(4)? as i32)
    }
    pub fn count(&mut self) -> Result<usize> {
        let n = self.int()? as usize;
        if n > self.0.len() - self.1 {
            return Err("JDWP 条目数量无效".into());
        }
        Ok(n)
    }
    pub fn id(&mut self, size: usize) -> Result<u64> {
        let mut b = [0; 8];
        b[8 - size..].copy_from_slice(self.take(size)?);
        Ok(u64::from_be_bytes(b))
    }
    pub fn string(&mut self) -> Result<String> {
        let n = self.count()?;
        Ok(String::from_utf8_lossy(self.take(n)?).into_owned())
    }
}
pub(super) struct Wire {
    socket: TcpStream,
    sequence: u32,
    events: VecDeque<Reply>,
    pub field: usize,
    pub method: usize,
    pub object: usize,
    pub class: usize,
    pub frame: usize,
}
const TIMEOUT: Duration = Duration::from_secs(5);
fn io_error(e: io::Error) -> String {
    format!("JDWP 连接异常: {e}")
}
impl Wire {
    pub fn connect(mut socket: TcpStream) -> Result<Self> {
        socket.set_nonblocking(false).map_err(io_error)?;
        socket.set_nodelay(true).map_err(io_error)?;
        socket.set_read_timeout(Some(TIMEOUT)).map_err(io_error)?;
        socket.set_write_timeout(Some(TIMEOUT)).map_err(io_error)?;
        socket.write_all(b"JDWP-Handshake").map_err(io_error)?;
        let mut hello = [0; 14];
        socket.read_exact(&mut hello).map_err(io_error)?;
        if hello != *b"JDWP-Handshake" {
            return Err("JDWP 握手失败".into());
        }
        let mut w = Self {
            socket,
            sequence: 0,
            events: VecDeque::new(),
            field: 0,
            method: 0,
            object: 0,
            class: 0,
            frame: 0,
        };
        let mut sizes = w.call(1, 7, &[])?;
        for size in [
            &mut w.field,
            &mut w.method,
            &mut w.object,
            &mut w.class,
            &mut w.frame,
        ] {
            *size = sizes.int()? as usize;
            if !(1..=8).contains(size) {
                return Err("JDWP ID 宽度无效".into());
            }
        }
        Ok(w)
    }
    fn packet(&mut self) -> Result<Option<Reply>> {
        let mut header = [0; 11];
        self.socket.read_exact(&mut header).map_err(io_error)?;
        let length = u32::from_be_bytes(header[0..4].try_into().unwrap()) as usize;
        if !(11..=32 * 1024 * 1024).contains(&length) {
            return Err("JDWP 数据包大小异常".into());
        }
        let mut data = vec![0; length - 11];
        self.socket.read_exact(&mut data).map_err(io_error)?;
        if header[8] == 128 && header[4..8] == self.sequence.to_be_bytes() {
            let code = u16::from_be_bytes([header[9], header[10]]);
            if code != 0 {
                return Err(format!("JDWP 错误 {code}"));
            }
            Ok(Some(Reply(data, 0)))
        } else if header[8..] == [0, 64, 100] && self.events.len() < 1024 {
            self.events.push_back(Reply(data, 0));
            Ok(None)
        } else {
            Err("JDWP 收到意外数据包".into())
        }
    }
    pub fn call(&mut self, set: u8, command: u8, args: &[u8]) -> Result<Reply> {
        self.sequence = self.sequence.wrapping_add(1);
        let mut b = Vec::with_capacity(11 + args.len());
        b.int((11 + args.len()) as i32);
        b.extend(self.sequence.to_be_bytes());
        b.extend([0, set, command]);
        b.extend(args);
        self.socket.write_all(&b).map_err(io_error)?;
        loop {
            if let Some(reply) = self.packet()? {
                return Ok(reply);
            }
        }
    }
    pub fn event(&mut self, wait: bool) -> Result<Option<Reply>> {
        if self.events.is_empty() {
            if !wait {
                self.socket
                    .set_read_timeout(Some(Duration::from_millis(30)))
                    .map_err(io_error)?;
                let ready = self.socket.peek(&mut [0; 1]);
                self.socket
                    .set_read_timeout(Some(TIMEOUT))
                    .map_err(io_error)?;
                match ready {
                    Err(e)
                        if matches!(
                            e.kind(),
                            io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                        ) =>
                    {
                        return Ok(None)
                    }
                    Err(e) => return Err(io_error(e)),
                    _ => {}
                }
            }
            if self.packet()?.is_some() {
                return Err("JDWP 收到意外响应".into());
            }
        }
        Ok(self.events.pop_front())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn negotiated_ids_are_big_endian_and_strings_use_byte_lengths() {
        let mut bytes = vec![];
        bytes.id(0x01020304, 4);
        bytes.id(u64::MAX, 8);
        bytes.string("中文");
        assert_eq!(&bytes[..4], &[1, 2, 3, 4]);
        assert_eq!(&bytes[12..16], &[0, 0, 0, 6]);
        let mut reply = Reply(bytes, 0);
        assert_eq!(reply.id(4).unwrap(), 0x01020304);
        assert_eq!(reply.id(8).unwrap(), u64::MAX);
        assert_eq!(reply.string().unwrap(), "中文");
        assert!(reply.byte().is_err());
    }
    #[test]
    fn reject_bad_length_and_truncated_values() {
        assert!(Reply(vec![255; 4], 0).count().is_err());
        assert!(Reply(vec![0, 0, 0, 2, 1], 0).string().is_err());
        assert!(Reply(vec![0; 7], 0).id(8).is_err());
    }
}
