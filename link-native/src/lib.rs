pub mod endpoint;
pub mod peer;
pub mod spake2;
pub mod stream;

fn error(message: impl std::fmt::Display) -> napi::Error {
    napi::Error::from_reason(message.to_string())
}
