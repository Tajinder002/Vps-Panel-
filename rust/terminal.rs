// Optional Linux PTY bridge. No listener, credentials or shell selection.
// The parent owns the session and passes only the already open PTY master.
// Blocking in either direction cannot stall the other direction or the agent.
use std::{env, fs::File, io::{self, Read, Write}, os::unix::io::FromRawFd, thread};

fn pump(mut src: impl Read, mut dst: impl Write) -> io::Result<()> {
    let mut buf = [0u8; 32768];
    loop {
        match src.read(&mut buf) {
            Ok(0) => return Ok(()),
            Ok(n) => { dst.write_all(&buf[..n])?; dst.flush()?; }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) if e.raw_os_error() == Some(5) => return Ok(()), // Linux PTY hangup
            Err(e) => return Err(e),
        }
    }
}

fn main() -> io::Result<()> {
    let fd: i32 = env::args().nth(1).and_then(|a| a.parse().ok())
        .filter(|n| *n > 2).expect("expected an inherited PTY");
    // SAFETY: pass_fds supplies this descriptor and this process takes ownership once.
    let master = unsafe { File::from_raw_fd(fd) };
    let writer = master.try_clone()?;
    thread::spawn(move || {
        let result = pump(io::stdin().lock(), writer);
        std::process::exit(if result.is_ok() { 0 } else { 1 });
    });
    pump(master, io::stdout().lock())
}
