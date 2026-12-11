use crate::runtime::Log;
use std::{io::{self, Read, Write}, net::Shutdown, os::{fd::AsRawFd, unix::net::UnixStream}, sync::{Arc, Mutex}, thread};

// One reader owns the guest stdout for its whole lifetime. A new daemon connection
// always starts at a frame boundary, even if its predecessor disconnected mid-frame.
pub struct Relay {
    guest: UnixStream,
    attached: Arc<Mutex<Option<UnixStream>>>,
    pending: Mutex<PendingFrame>,
}

#[derive(Default)]
struct PendingFrame { bytes: Vec<u8>, sent: usize }

impl PendingFrame {
    // A frozen guest may stop accepting bytes indefinitely. Preserve the cursor
    // across daemon connections so a disconnect never leaves a partial header.
    fn drain(&mut self, guest: &UnixStream, peer: &UnixStream) -> io::Result<bool> {
        #[cfg(target_os = "linux")]
        let disconnect = libc::POLLRDHUP;
        #[cfg(not(target_os = "linux"))]
        let disconnect = 0;
        let mut fds = [
            libc::pollfd { fd: guest.as_raw_fd(), events: libc::POLLOUT, revents: 0 },
            libc::pollfd { fd: peer.as_raw_fd(), events: if cfg!(target_os = "linux") { disconnect } else { libc::POLLIN }, revents: 0 },
        ];
        while self.sent < self.bytes.len() {
            if unsafe { libc::poll(fds.as_mut_ptr(), 2, -1) } < 0 {
                let error = io::Error::last_os_error();
                if error.kind() == io::ErrorKind::Interrupted { continue; }
                return Err(error);
            }
            if fds[1].revents & (disconnect | libc::POLLHUP | libc::POLLERR) != 0 { return Ok(false); }
            #[cfg(not(target_os = "linux"))]
            if fds[1].revents & libc::POLLIN != 0 {
                let mut byte = 0u8;
                let count = unsafe { libc::recv(peer.as_raw_fd(), (&mut byte as *mut u8).cast(), 1, libc::MSG_PEEK | libc::MSG_DONTWAIT) };
                if count == 0 { return Ok(false); }
                if count < 0 { return Err(io::Error::last_os_error()); }
            }
            let bytes = &self.bytes[self.sent..];
            let sent = unsafe { libc::send(guest.as_raw_fd(), bytes.as_ptr().cast(), bytes.len(), libc::MSG_DONTWAIT | libc::MSG_NOSIGNAL) };
            if sent < 0 {
                let error = io::Error::last_os_error();
                if matches!(error.kind(), io::ErrorKind::Interrupted | io::ErrorKind::WouldBlock) { continue; }
                return Err(error);
            }
            if sent == 0 { return Err(io::Error::from(io::ErrorKind::WriteZero)); }
            self.sent += sent as usize;
        }
        Ok(true)
    }
}

/// Reads the guest's socket, which is non-blocking (see `Relay::new`), waiting for each read.
struct Waiting(UnixStream);

impl Read for Waiting {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        loop {
            match self.0.read(bytes) {
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    let mut fds = [libc::pollfd { fd: self.0.as_raw_fd(), events: libc::POLLIN, revents: 0 }];
                    if unsafe { libc::poll(fds.as_mut_ptr(), 1, -1) } < 0 {
                        let error = io::Error::last_os_error();
                        if error.kind() != io::ErrorKind::Interrupted { return Err(error); }
                    }
                }
                result => return result,
            }
        }
    }
}

fn packet(stream: &mut impl Read) -> io::Result<Option<Vec<u8>>> {
    let mut header = [0u8; 4];
    if stream.read(&mut header[..1])? == 0 { return Ok(None); }
    stream.read_exact(&mut header[1..])?;
    let count = u32::from_be_bytes(header) as usize;
    if !(5..=(64 << 20) + 5).contains(&count) { return Err(io::Error::other("Invalid environment frame")); }
    let mut bytes = vec![0; count + 4];
    bytes[..4].copy_from_slice(&header);
    stream.read_exact(&mut bytes[4..])?;
    Ok(Some(bytes))
}

impl Relay {
    /// The guest's socket is made non-blocking for both directions, since the reader and the sender
    /// share it. A send that the socket has no room for then returns at once: on macOS a send with
    /// MSG_DONTWAIT on a blocking socket can still wait while the reader waits in `recv`.
    /// A failure of the guest's output goes to `log` after `label`, which names the environment.
    pub fn new(guest: UnixStream, log: Log, label: String) -> io::Result<Self> {
        guest.set_nonblocking(true)?;
        let mut reader = Waiting(guest.try_clone()?);
        let attached = Arc::new(Mutex::new(None::<UnixStream>));
        let sink = attached.clone();
        thread::spawn(move || {
            let result = (|| -> io::Result<()> {
                while let Some(frame) = packet(&mut reader)? {
                    let peer = sink.lock().unwrap().as_ref().map(UnixStream::try_clone).transpose()?;
                    if let Some(mut peer) = peer && peer.write_all(&frame).is_err() {
                        peer.shutdown(Shutdown::Both)?;
                    }
                }
                Ok(())
            })();
            if let Err(error) = result {
                let mut log = log.lock().unwrap();
                writeln!(log, "{label}: {error}").and_then(|()| log.flush()).expect("Writing a failed environment output to the log");
            }
            if let Some(peer) = sink.lock().unwrap().as_ref() { let _ = peer.shutdown(Shutdown::Both); }
        });
        Ok(Self { guest, attached, pending: Mutex::default() })
    }

    /// Shuts the guest's socket: the reader reads its end and shuts the attached connection.
    pub fn close(&self) -> io::Result<()> {
        match self.guest.shutdown(Shutdown::Both) {
            // macOS reports a socket whose peer has gone as not connected; it is shut already.
            Err(error) if error.kind() == io::ErrorKind::NotConnected => Ok(()),
            result => result,
        }
    }

    pub fn attach(&self, mut peer: UnixStream) -> io::Result<()> {
        let mut slot = self.attached.lock().unwrap();
        if slot.is_some() { return super::reply(&mut peer, serde_json::json!({"error":"Environment stream already attached"})); }
        super::reply(&mut peer, serde_json::json!({"ok":true}))?;
        *slot = Some(peer.try_clone()?);
        drop(slot);
        let incoming = (|| -> io::Result<()> {
            let mut pending = self.pending.lock().unwrap();
            while pending.drain(&self.guest, &peer)? {
                *pending = PendingFrame::default();
                let Some(bytes) = packet(&mut peer)? else { break };
                pending.bytes = bytes;
            }
            Ok(())
        })();
        self.attached.lock().unwrap().take();
        incoming
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A relay whose failures go to a log the test can read.
    fn relay(guest: UnixStream) -> (Relay, Arc<Mutex<Vec<u8>>>) {
        let log = Arc::new(Mutex::new(Vec::new()));
        (Relay::new(guest, log.clone(), "Environment test output".to_owned()).unwrap(), log)
    }

    // Linux check W15 round 11 item 8: the log names the environment whose output failed.
    #[test]
    fn logs_a_failure_of_the_guest_output_with_its_environment() {
        let (mut guest, host) = UnixStream::pair().unwrap();
        let (relay, log) = relay(host);
        let (mut client, peer) = UnixStream::pair().unwrap();
        thread::scope(|scope| {
            let attached = scope.spawn(|| relay.attach(peer));
            acknowledged(&mut client);
            // A frame shorter than any envd sends ends the reader.
            guest.write_all(&[0, 0, 0, 1, 0]).unwrap();
            client.set_read_timeout(Some(std::time::Duration::from_secs(10))).unwrap();
            assert_eq!(client.read(&mut [0; 1]).unwrap(), 0);
            drop(client);
            attached.join().unwrap().unwrap();
        });
        assert_eq!(String::from_utf8(log.lock().unwrap().clone()).unwrap(), "Environment test output: Invalid environment frame\n");
    }

    fn acknowledged(client: &mut UnixStream) {
        let mut header = [0; 4];
        client.read_exact(&mut header).unwrap();
        let mut ack = vec![0; u32::from_be_bytes(header) as usize];
        client.read_exact(&mut ack).unwrap();
        assert_eq!(serde_json::from_slice::<serde_json::Value>(&ack).unwrap()["ok"], true);
    }

    #[test]
    fn transfers_a_pending_frame_to_a_new_connection_when_the_guest_is_frozen() {
        let (mut guest, host) = UnixStream::pair().unwrap();
        let (mut client, peer) = UnixStream::pair().unwrap();
        let (relay, _) = relay(host);
        let mut frame = vec![0; 4 + (4 << 20)];
        frame[..4].copy_from_slice(&(4u32 << 20).to_be_bytes());
        thread::scope(|scope| {
            let first = scope.spawn(|| relay.attach(peer));
            acknowledged(&mut client);
            client.write_all(&frame).unwrap();
            drop(client);
            first.join().unwrap().unwrap();
            let (mut client, next) = UnixStream::pair().unwrap();
            let second = scope.spawn(|| relay.attach(next));
            acknowledged(&mut client);
            assert_eq!(packet(&mut guest).unwrap().unwrap(), frame);
            drop(client);
            second.join().unwrap().unwrap();
        });
    }

    // Linux check W15 round 8 item 5: the connection ends while the guest reads nothing, so the frame
    // waits half sent. The attach returns at once, and the next connection sends the rest.
    #[test]
    fn ends_an_attach_whose_connection_closes_while_the_guest_reads_nothing() {
        use std::{sync::mpsc, time::Duration};
        let (mut guest, host) = UnixStream::pair().unwrap();
        let (mut client, peer) = UnixStream::pair().unwrap();
        let relay = Arc::new(relay(host).0);
        let mut frame = vec![0; 4 + (4 << 20)];
        frame[..4].copy_from_slice(&(4u32 << 20).to_be_bytes());
        let (done, finished) = mpsc::channel();
        let first = { let relay = relay.clone(); thread::spawn(move || done.send(relay.attach(peer).map_err(|error| error.to_string())).unwrap()) };
        acknowledged(&mut client);
        client.write_all(&frame).unwrap();
        // The relay has sent what the guest's socket takes and waits for room when the client leaves.
        thread::sleep(Duration::from_millis(300));
        drop(client);
        let outcome = finished.recv_timeout(Duration::from_secs(10));
        if outcome.is_err() {
            // Let the stuck attach finish before the test reports it.
            let mut sink = vec![0; 1 << 16];
            let mut total = 0;
            while total < frame.len() { total += guest.read(&mut sink).unwrap(); }
            first.join().unwrap();
            panic!("the attach did not return within 10 s of the connection closing");
        }
        outcome.unwrap().unwrap();
        first.join().unwrap();
        let (mut client, next) = UnixStream::pair().unwrap();
        let second = { let relay = relay.clone(); thread::spawn(move || relay.attach(next)) };
        acknowledged(&mut client);
        assert_eq!(packet(&mut guest).unwrap().unwrap(), frame);
        drop(client);
        second.join().unwrap().unwrap();
    }

    // Linux check W15 round 8 item 1: closing an environment's relay ends its reader and the
    // connection attached to it.
    #[test]
    fn closing_a_relay_ends_its_reader_and_the_attached_connection() {
        let (_guest, host) = UnixStream::pair().unwrap();
        let (mut client, peer) = UnixStream::pair().unwrap();
        let relay = Arc::new(relay(host).0);
        let attached = { let relay = relay.clone(); thread::spawn(move || relay.attach(peer)) };
        acknowledged(&mut client);
        client.set_read_timeout(Some(std::time::Duration::from_secs(10))).unwrap();
        relay.close().unwrap();
        // The reader, once its socket ends, shuts the attached connection.
        assert_eq!(client.read(&mut [0; 1]).unwrap(), 0);
        attached.join().unwrap().unwrap();
    }

    #[test]
    fn reconnects_at_frame_boundaries_after_an_incomplete_request() {
        let (mut guest, stream) = UnixStream::pair().unwrap();
        let (relay, _) = relay(stream);
        let frame = [0, 0, 0, 6, 1, 0, 0, 0, 1, 42];
        thread::scope(|scope| {
            for round in 0..2 {
                let (mut client, peer) = UnixStream::pair().unwrap();
                let handler = scope.spawn(|| relay.attach(peer));
                acknowledged(&mut client);
                client.write_all(&frame).unwrap();
                assert_eq!(packet(&mut guest).unwrap().unwrap(), frame);
                guest.write_all(&frame).unwrap();
                assert_eq!(packet(&mut client).unwrap().unwrap(), frame);
                if round == 0 { client.write_all(&frame[..5]).unwrap(); }
                drop(client);
                assert_eq!(handler.join().unwrap().is_err(), round == 0);
            }
        });
    }
}
