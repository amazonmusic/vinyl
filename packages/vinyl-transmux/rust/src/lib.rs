//! MPEG-TS and ADTS to fragmented MP4 transmuxing for `@amazon/vinyl-transmux`, compiled to
//! WebAssembly (`wasm32v1-none`, the WebAssembly 1.0 feature set, for the widest engine
//! support). Ported from the `vinyl-transmux` crate of Vinyl's Rust implementation, without its
//! single-track option and with timestamps from the input.
//!
//! The WebAssembly interface (all integers are `u32`, pointers into the module's memory):
//!
//! - `alloc(len) -> ptr`, `dealloc(ptr, len)`: memory for input.
//! - `transmuxer_new() -> handle`, `transmuxer_free(handle)`.
//! - `transmux(handle, ptr, len) -> status`: 0 on success, else 1 (see `error_*`).
//! - `init_ptr/init_len(handle)`, `init_version(handle)`: the init segment, and a counter that
//!   changes when it does.
//! - `media_ptr/media_len(handle)`, `duration(handle) -> f64`: the last result.
//! - `codecs_ptr/codecs_len(handle)`: ASCII, comma-separated, video first.
//! - `error_ptr/error_len(handle)`: the last error message (ASCII).
//! - `release_result(handle)`: frees the last media segment.

#![cfg_attr(all(target_family = "wasm", not(test)), no_std)]

extern crate alloc;

pub mod adts;
mod bytes;
pub mod h264;
pub mod mp4;
pub mod mpegts;
pub mod transmux;

#[cfg(all(target_family = "wasm", not(test)))]
mod wasm;

pub use transmux::{Error, Output, Transmuxer};

#[cfg(test)]
mod tests;
