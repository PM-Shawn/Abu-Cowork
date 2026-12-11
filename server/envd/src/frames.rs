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
    use crate::stream::Stream;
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

    fn non_blocking(fd: impl std::os::fd::AsFd) {
        use rustix::fs::{OFlags, fcntl_getfl, fcntl_setfl};
        fcntl_setfl(&fd, fcntl_getfl(&fd).unwrap() | OFlags::NONBLOCK).unwrap();
    }

    fn payload() -> Vec<u8> { (0..8 << 20).map(|index| (index % 251) as u8).collect() }

    // Linux check W15 round 9 item 1: gVisor gives envd a non-blocking stdout (see `main`). A frame
    // far larger than the pipe holds is written whole while the reader takes it slowly.
    #[test]
    fn writes_a_whole_frame_to_a_non_blocking_pipe_whose_reader_is_slow() {
        let (mut reader, writer) = io::pipe().unwrap();
        non_blocking(&writer);
        let received = std::thread::spawn(move || {
            let mut bytes = Vec::new();
            let mut chunk = vec![0; 64 << 10];
            loop {
                std::thread::sleep(std::time::Duration::from_millis(1));
                match reader.read(&mut chunk).unwrap() {
                    0 => return bytes,
                    count => bytes.extend_from_slice(&chunk[..count]),
                }
            }
        });
        let payload = payload();
        let mut out = Stream::new(writer);
        Frame::send(&mut out, 1, 7, &payload).unwrap();
        drop(out);
        let frame = Frame::read(&mut &received.join().unwrap()[..]).unwrap().unwrap();
        assert_eq!((frame.channel, frame.id, frame.bytes == payload), (1, 7, true));
    }

    #[test]
    fn reads_a_whole_frame_from_a_non_blocking_pipe_whose_writer_is_slow() {
        let (reader, mut writer) = io::pipe().unwrap();
        non_blocking(&reader);
        let payload = payload();
        let mut bytes = Vec::new();
        Frame::send(&mut bytes, 2, 9, &payload).unwrap();
        let sender = std::thread::spawn(move || {
            for chunk in bytes.chunks(64 << 10) {
                std::thread::sleep(std::time::Duration::from_millis(1));
                writer.write_all(chunk).unwrap();
            }
        });
        let frame = Frame::read(&mut Stream::new(reader)).unwrap().unwrap();
        sender.join().unwrap();
        assert_eq!((frame.channel, frame.id, frame.bytes == payload), (2, 9, true));
    }
}
