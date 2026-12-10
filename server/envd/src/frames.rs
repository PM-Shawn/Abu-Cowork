use std::io::{self, Read, Write};

pub struct Frame { pub channel: u8, pub id: u32, pub bytes: Vec<u8> }
pub const MAX_PAYLOAD: usize = 64 << 20;

impl Frame {
    pub fn read(input: &mut impl Read) -> io::Result<Option<Self>> {
        let mut header = [0u8; 9];
        if input.read(&mut header[..1])? == 0 { return Ok(None); }
        input.read_exact(&mut header[1..4])?;
        let length = u32::from_be_bytes(header[..4].try_into().unwrap()) as usize;
        if !(5..=MAX_PAYLOAD + 5).contains(&length) { return Err(io::Error::other("Invalid frame length")); }
        input.read_exact(&mut header[4..])?;
        if header[4] > 6 { return Err(io::Error::other("Unknown frame channel")); }
        let mut bytes = vec![0; length - 5];
        input.read_exact(&mut bytes)?;
        Ok(Some(Self { channel: header[4], id: u32::from_be_bytes(header[5..].try_into().unwrap()), bytes }))
    }

    pub fn send(out: &mut impl Write, channel: u8, id: u32, bytes: &[u8]) -> io::Result<()> {
        if bytes.len() > MAX_PAYLOAD || channel > 6 { return Err(io::Error::other("Invalid outgoing frame")); }
        out.write_all(&((bytes.len() + 5) as u32).to_be_bytes())?;
        out.write_all(&[channel])?;
        out.write_all(&id.to_be_bytes())?;
        out.write_all(bytes)?;
        out.flush()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn wire_format_and_invalid_headers() {
        let mut bytes = vec![];
        Frame::send(&mut bytes, 1, 0x1020304, b"ok").unwrap();
        assert_eq!(bytes, b"\0\0\0\x07\x01\x01\x02\x03\x04ok");
        assert_eq!(Frame::read(&mut &bytes[..]).unwrap().unwrap().bytes, b"ok");
        for input in [&bytes[..2], &bytes[..10], &[0xff; 4], &[0; 4]] {
            assert!(Frame::read(&mut &input[..]).is_err());
        }
    }
}
