//! Big-endian byte writing and bounds-checked reading.

use alloc::vec::Vec;

/// Big-endian appends onto a `Vec<u8>`.
pub(crate) trait Put {
    fn put_u8(&mut self, v: u8);
    fn put_u16(&mut self, v: u16);
    fn put_u32(&mut self, v: u32);
    fn put_u64(&mut self, v: u64);
    fn put_i16(&mut self, v: i16);
    fn put_i32(&mut self, v: i32);
    fn put_type(&mut self, t: &[u8; 4]);
    fn put_zeros(&mut self, n: usize);
}

impl Put for Vec<u8> {
    #[inline]
    fn put_u8(&mut self, v: u8) {
        self.push(v)
    }
    #[inline]
    fn put_u16(&mut self, v: u16) {
        self.extend_from_slice(&v.to_be_bytes())
    }
    #[inline]
    fn put_u32(&mut self, v: u32) {
        self.extend_from_slice(&v.to_be_bytes())
    }
    #[inline]
    fn put_u64(&mut self, v: u64) {
        self.extend_from_slice(&v.to_be_bytes())
    }
    #[inline]
    fn put_i16(&mut self, v: i16) {
        self.extend_from_slice(&v.to_be_bytes())
    }
    #[inline]
    fn put_i32(&mut self, v: i32) {
        self.extend_from_slice(&v.to_be_bytes())
    }
    #[inline]
    fn put_type(&mut self, t: &[u8; 4]) {
        self.extend_from_slice(t)
    }
    #[inline]
    fn put_zeros(&mut self, n: usize) {
        self.resize(self.len() + n, 0)
    }
}

/// Byte `i` of `data`, or 0 past its end.
#[inline]
pub(crate) fn at(data: &[u8], i: usize) -> u8 {
    match data.get(i) {
        Some(b) => *b,
        None => 0,
    }
}

/// `data[start..end]`, clamped to `data`.
#[inline]
pub(crate) fn sub(data: &[u8], start: usize, end: usize) -> &[u8] {
    let end = end.min(data.len());
    let start = start.min(end);
    match data.get(start..end) {
        Some(s) => s,
        None => &[],
    }
}

/// Starts a box: writes a size placeholder and the type, returning the box's start, to pass to
/// [`end_box`] once its payload is written.
#[inline]
pub(crate) fn begin_box(w: &mut Vec<u8>, t: &[u8; 4]) -> usize {
    let start = w.len();
    w.put_u32(0);
    w.put_type(t);
    start
}

/// Starts a full box (a box with a version and 24-bit flags).
#[inline]
pub(crate) fn begin_full_box(w: &mut Vec<u8>, t: &[u8; 4], version: u8, flags: u32) -> usize {
    let start = begin_box(w, t);
    w.put_u32((u32::from(version) << 24) | (flags & 0x00ff_ffff));
    start
}

/// Writes the size of the box started at `start`.
#[inline]
pub(crate) fn end_box(w: &mut [u8], start: usize) {
    let size = (w.len() - start) as u32;
    patch_u32(w, start, size);
}

/// Overwrites the big-endian u32 at `pos`.
#[inline]
pub(crate) fn patch_u32(w: &mut [u8], pos: usize, v: u32) {
    if let Some(slot) = w.get_mut(pos..pos + 4) {
        slot.copy_from_slice(&v.to_be_bytes());
    }
}
