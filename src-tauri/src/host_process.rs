use std::{
    io,
    process::{Child, Command},
};

pub const SUPPORTED: bool = cfg!(desktop);

pub fn spawn(command: &mut Command) -> io::Result<Child> {
    spawn_if_supported(command, SUPPORTED)
}

fn spawn_if_supported(command: &mut Command, supported: bool) -> io::Result<Child> {
    if !supported {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "Starting system processes is not supported on this device.",
        ));
    }
    command.spawn()
}

#[cfg(all(test, desktop, unix))]
mod tests {
    use super::*;

    #[test]
    fn mobile_refuses_even_an_explicit_executable_desktop_can_run() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "exit 42"]);
        let error = spawn_if_supported(&mut command, false).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::Unsupported);

        let status = spawn(&mut command).unwrap().wait().unwrap();
        assert_eq!(status.code(), Some(42));
    }
}
