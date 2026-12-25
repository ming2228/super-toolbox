use std::io::{self, ErrorKind};
use std::net::{Ipv4Addr, TcpListener};

pub const PREFERRED_PORT: u16 = if crate::DEBUG_CHANNEL { 47873 } else { 47863 };

pub fn bind(preferred: u16) -> io::Result<TcpListener> {
    // Keep the bound socket so another process cannot claim the port between
    // checking availability and starting Axum.
    match TcpListener::bind((Ipv4Addr::LOCALHOST, preferred)) {
        Err(err) if err.kind() == ErrorKind::AddrInUse => {
            TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        }
        result => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_preferred_port_or_falls_back_without_displacing_the_owner() -> io::Result<()> {
        let first = bind(PREFERRED_PORT)?;
        let address = first.local_addr()?;
        assert!(address.ip().is_loopback());
        let other = bind(address.port())?;
        assert!(other.local_addr()?.ip().is_loopback());
        assert_ne!(other.local_addr()?.port(), address.port());
        assert_eq!(first.local_addr()?, address);
        drop(first);
        let again = bind(address.port())?;
        assert_eq!(again.local_addr()?, address);
        Ok(())
    }
}
