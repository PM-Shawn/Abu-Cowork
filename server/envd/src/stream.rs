use rustix::{event::{PollFd, PollFlags, poll}, io::Errno};
use std::{io::{self, Read, Write}, os::fd::{AsFd, OwnedFd}};

/// A standard stream of envd. Under runsc envd's standard output carries O_NONBLOCK (its standard
/// input, the same socket, does not), so a full socket answers a write with EAGAIN. Each call waits
/// until the stream accepts or offers bytes, so a frame is always written whole and a later frame
/// never lands inside it.
pub struct Stream(OwnedFd);

impl Stream {
    pub fn new(fd: impl Into<OwnedFd>) -> Self { Self(fd.into()) }

    fn wait(&self, flags: PollFlags) -> io::Result<()> {
        let mut fds = [PollFd::new(&self.0, flags)];
        loop {
            match poll(&mut fds, None) {
                Ok(_) => return Ok(()),
                Err(Errno::INTR) => continue,
                Err(error) => return Err(error.into()),
            }
        }
    }
}

impl Read for Stream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        loop {
            match rustix::io::read(self.0.as_fd(), &mut *buf) {
                Ok(count) => return Ok(count),
                Err(Errno::AGAIN) => self.wait(PollFlags::IN)?,
                Err(Errno::INTR) => continue,
                Err(error) => return Err(error.into()),
            }
        }
    }
}

impl Write for Stream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        loop {
            match rustix::io::write(self.0.as_fd(), buf) {
                Ok(count) => return Ok(count),
                Err(Errno::AGAIN) => self.wait(PollFlags::OUT)?,
                Err(Errno::INTR) => continue,
                Err(error) => return Err(error.into()),
            }
        }
    }

    fn flush(&mut self) -> io::Result<()> { Ok(()) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frames::Frame;
    use std::{os::unix::net::UnixStream, thread, time::Duration};

    #[test]
    fn writes_and_reads_whole_frames_through_non_blocking_sockets() {
        let (writer, reader) = UnixStream::pair().unwrap();
        writer.set_nonblocking(true).unwrap();
        reader.set_nonblocking(true).unwrap();
        let payload: Vec<u8> = (0..8 << 20).map(|i| i as u8).collect();
        let expected = payload.clone();
        let sending = thread::spawn(move || {
            let mut out = Stream::new(writer);
            Frame::send(&mut out, 4, 7, &payload).unwrap();
            Frame::send(&mut out, 0, 8, b"{}").unwrap();
        });
        // The reader starts after the socket is full, so the writer meets EAGAIN before any byte is read.
        thread::sleep(Duration::from_millis(200));
        let mut input = Stream::new(reader);
        let frame = Frame::read(&mut input).unwrap().unwrap();
        assert_eq!((frame.channel, frame.id), (4, 7));
        assert!(frame.bytes == expected);
        let next = Frame::read(&mut input).unwrap().unwrap();
        assert_eq!((next.channel, next.id, next.bytes.as_slice()), (0, 8, b"{}".as_slice()));
        sending.join().unwrap();
        assert!(Frame::read(&mut input).unwrap().is_none());
    }
}
