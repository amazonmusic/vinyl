//! The WebAssembly interface (see the crate docs), allocator and panic handler.

use alloc::boxed::Box;
use alloc::vec::Vec;
use core::alloc::{GlobalAlloc, Layout};
use core::arch::wasm32;
use core::ptr::null_mut;

use crate::transmux::Transmuxer;

/// A size-class allocator over `memory.grow`: blocks are powers of two, freed blocks are kept
/// on a free list per size and reused. Segments are transmuxed one at a time with buffers of
/// similar sizes, which this suits; memory is never returned to the engine (WebAssembly can't
/// shrink it).
struct Allocator;

const MIN_CLASS: usize = 4; // 16 bytes
const CLASSES: usize = 32;
const PAGE_SIZE: usize = 65536;

static mut FREE: [usize; CLASSES] = [0; CLASSES];
static mut NEXT: usize = 0;
static mut END: usize = 0;

extern "C" {
    static __heap_base: u8;
}

#[inline]
fn class_of(layout: &Layout) -> Option<usize> {
    let size = layout.size().max(layout.align()).max(1 << MIN_CLASS);
    let class = (usize::BITS - (size - 1).leading_zeros()) as usize;
    (class < CLASSES).then_some(class)
}

unsafe impl GlobalAlloc for Allocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let Some(class) = class_of(&layout) else { return null_mut() };
        let free = &raw mut FREE;
        let head = (*free)[class];
        if head != 0 {
            (*free)[class] = *(head as *const usize);
            return head as *mut u8;
        }
        let size = 1usize << class;
        // Blocks are aligned to their size, up to a page.
        let align = size.min(PAGE_SIZE);
        if END == 0 {
            NEXT = core::ptr::addr_of!(__heap_base) as usize;
            END = wasm32::memory_size(0) * PAGE_SIZE;
        }
        let start = (NEXT + align - 1) & !(align - 1);
        let Some(end) = start.checked_add(size) else { return null_mut() };
        if end > END {
            let pages = (end - END).div_ceil(PAGE_SIZE);
            if wasm32::memory_grow(0, pages) == usize::MAX {
                return null_mut();
            }
            END += pages * PAGE_SIZE;
        }
        NEXT = end;
        start as *mut u8
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        let Some(class) = class_of(&layout) else { return };
        let free = &raw mut FREE;
        *(ptr as *mut usize) = (*free)[class];
        (*free)[class] = ptr as usize;
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let new_layout = Layout::from_size_align_unchecked(new_size, layout.align());
        if class_of(&layout).is_some() && class_of(&layout) == class_of(&new_layout) {
            return ptr;
        }
        let new = self.alloc(new_layout);
        if !new.is_null() {
            core::ptr::copy_nonoverlapping(ptr, new, layout.size().min(new_size));
            self.dealloc(ptr, layout);
        }
        new
    }
}

#[global_allocator]
static ALLOCATOR: Allocator = Allocator;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    wasm32::unreachable()
}

pub struct Handle {
    transmuxer: Transmuxer,
    media: Vec<u8>,
    duration: f64,
    error: &'static str,
    init_version: u32,
    init_len: usize,
}

#[inline]
unsafe fn get<'a>(handle: *const Handle) -> &'a Handle {
    &*handle
}

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut v: Vec<u8> = Vec::with_capacity(len.max(1));
    let ptr = v.as_mut_ptr();
    core::mem::forget(v);
    ptr
}

/// # Safety
/// `ptr` and `len` must come from [`alloc`].
#[no_mangle]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    drop(Vec::from_raw_parts(ptr, 0, len.max(1)));
}

#[no_mangle]
pub extern "C" fn transmuxer_new(tracks: u32) -> *mut Handle {
    Box::into_raw(Box::new(Handle {
        transmuxer: Transmuxer::with_tracks(tracks),
        media: Vec::new(),
        duration: 0.0,
        error: "",
        init_version: 0,
        init_len: 0,
    }))
}

/// # Safety
/// `handle` must come from [`transmuxer_new`] and not be used after.
#[no_mangle]
pub unsafe extern "C" fn transmuxer_free(handle: *mut Handle) {
    drop(Box::from_raw(handle));
}

/// # Safety
/// `handle` must come from [`transmuxer_new`]; `ptr` and `len` must describe readable memory.
#[no_mangle]
pub unsafe extern "C" fn transmux(handle: *mut Handle, ptr: *const u8, len: usize) -> u32 {
    let h = &mut *handle;
    let data = core::slice::from_raw_parts(ptr, len);
    h.media = Vec::new();
    h.duration = 0.0;
    match h.transmuxer.transmux(data) {
        Ok(output) => {
            h.media = output.media_segment;
            h.duration = output.duration;
            let init_len = h.transmuxer.init_segment().map_or(0, <[u8]>::len);
            if init_len != h.init_len {
                h.init_len = init_len;
                h.init_version = h.init_version.wrapping_add(1);
            }
            0
        }
        Err(error) => {
            h.error = error.0;
            1
        }
    }
}

/// # Safety
/// `handle` must come from [`transmuxer_new`].
#[no_mangle]
pub unsafe extern "C" fn init_ptr(handle: *const Handle) -> *const u8 {
    get(handle).transmuxer.init_segment().map_or(core::ptr::null(), <[u8]>::as_ptr)
}

/// # Safety
/// `handle` must come from [`transmuxer_new`].
#[no_mangle]
pub unsafe extern "C" fn init_len(handle: *const Handle) -> usize {
    get(handle).transmuxer.init_segment().map_or(0, <[u8]>::len)
}

/// # Safety
/// `handle` must come from [`transmuxer_new`].
#[no_mangle]
pub unsafe extern "C" fn init_version(handle: *const Handle) -> u32 {
    get(handle).init_version
}

/// # Safety
/// `handle` must come from [`transmuxer_new`].
#[no_mangle]
pub unsafe extern "C" fn media_ptr(handle: *const Handle) -> *const u8 {
    get(handle).media.as_ptr()
}

/// # Safety
/// `handle` must come from [`transmuxer_new`].
#[no_mangle]
pub unsafe extern "C" fn media_len(handle: *const Handle) -> usize {
    get(handle).media.len()
}

/// # Safety
/// `handle` must come from [`transmuxer_new`].
#[no_mangle]
pub unsafe extern "C" fn duration(handle: *const Handle) -> f64 {
    get(handle).duration
}

/// # Safety
/// `handle` must come from [`transmuxer_new`].
#[no_mangle]
pub unsafe extern "C" fn codecs_ptr(handle: *const Handle) -> *const u8 {
    get(handle).transmuxer.codecs().as_ptr()
}

/// # Safety
/// `handle` must come from [`transmuxer_new`].
#[no_mangle]
pub unsafe extern "C" fn codecs_len(handle: *const Handle) -> usize {
    get(handle).transmuxer.codecs().len()
}

/// # Safety
/// `handle` must come from [`transmuxer_new`].
#[no_mangle]
pub unsafe extern "C" fn error_ptr(handle: *const Handle) -> *const u8 {
    get(handle).error.as_ptr()
}

/// # Safety
/// `handle` must come from [`transmuxer_new`].
#[no_mangle]
pub unsafe extern "C" fn error_len(handle: *const Handle) -> usize {
    get(handle).error.len()
}

/// # Safety
/// `handle` must come from [`transmuxer_new`].
#[no_mangle]
pub unsafe extern "C" fn release_result(handle: *mut Handle) {
    (&mut *handle).media = Vec::new();
}
