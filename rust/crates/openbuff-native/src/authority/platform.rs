//! OS boundary for repository admission, storage privacy and path identity.
#[cfg(unix)]
#[path = "platform_unix.rs"]
mod implementation;
#[cfg(windows)]
#[path = "platform_windows.rs"]
mod implementation;

pub(super) use implementation::*;
