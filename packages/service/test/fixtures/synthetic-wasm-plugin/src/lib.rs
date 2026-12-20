#![no_std]

use core::arch::wasm32::unreachable;
use core::panic::PanicInfo;

#[panic_handler]
fn panic(_: &PanicInfo) -> ! {
    unreachable()
}

// Reproducible standalone WebAssembly backend implementing Kiroshi backend contract 1.0
// without any JavaScript wrapper and with zero imports.
//
// Memory/record layout:
// - Host calls `alloc(byte_len) -> offset`, writes UTF-8 JSON bytes into `memory[offset..offset+len]`.
// - Host calls `invoke(offset, len)` or `resume(offset, len) -> record_offset`.
// - `memory[record_offset..record_offset+12]` holds three little-endian u32s:
//   `[tag, payload_offset, payload_len]`.

const BUF_CAP: usize = 8192;

static mut IN_BUF: [u8; BUF_CAP] = [0; BUF_CAP];
static mut OUT_BUF: [u8; BUF_CAP] = [0; BUF_CAP];
static mut SAVED_MODE: [u8; 32] = [0; 32];
static mut SAVED_MODE_LEN: usize = 0;
static mut SAVED_TEXT: [u8; 1024] = [0; 1024];
static mut SAVED_TEXT_LEN: usize = 0;
static mut STEP_COUNT: u32 = 0;
static mut REPLY: [u32; 3] = [0; 3];

#[no_mangle]
pub extern "C" fn alloc(size: u32) -> *mut u8 {
    if (size as usize) > BUF_CAP {
        unreachable();
    }
    (&raw mut IN_BUF).cast()
}

fn reply(tag: u32, len: usize) -> *const u32 {
    let ptr = (&raw const OUT_BUF) as usize as u32;
    unsafe {
        REPLY = [tag, ptr, len as u32];
    }
    (&raw const REPLY).cast()
}

struct Writer {
    pos: usize,
}

impl Writer {
    fn new() -> Self {
        Self { pos: 0 }
    }

    fn push_bytes(&mut self, bytes: &[u8]) {
        if self.pos + bytes.len() > BUF_CAP {
            unreachable();
        }
        unsafe {
            let dst = (&raw mut OUT_BUF) as *mut u8;
            core::ptr::copy_nonoverlapping(bytes.as_ptr(), dst.add(self.pos), bytes.len());
        }
        self.pos += bytes.len();
    }

    fn push_byte(&mut self, b: u8) {
        if self.pos >= BUF_CAP {
            unreachable();
        }
        unsafe {
            let dst = (&raw mut OUT_BUF) as *mut u8;
            *dst.add(self.pos) = b;
        }
        self.pos += 1;
    }

    fn push_json_string_raw(&mut self, raw_json_inner: &[u8]) {
        self.push_byte(b'"');
        self.push_bytes(raw_json_inner);
        self.push_byte(b'"');
    }
}

/// Extracts the raw inner bytes of the JSON string value for `"key":"<value>"` in `haystack`.
/// Preserves valid UTF-8 and JSON escape sequences verbatim so round-tripping Unicode works cleanly.
fn find_json_string_raw<'a>(haystack: &'a [u8], key: &[u8]) -> Option<&'a [u8]> {
    let n = haystack.len();
    let klen = key.len();
    let mut i = 0;
    while i + klen + 3 < n {
        if haystack[i] == b'"' && haystack[i + 1..i + 1 + klen] == *key && haystack[i + 1 + klen] == b'"' {
            let mut j = i + 2 + klen;
            while j < n && (haystack[j] == b' ' || haystack[j] == b'\t' || haystack[j] == b'\n' || haystack[j] == b'\r') {
                j += 1;
            }
            if j < n && haystack[j] == b':' {
                j += 1;
                while j < n && (haystack[j] == b' ' || haystack[j] == b'\t' || haystack[j] == b'\n' || haystack[j] == b'\r') {
                    j += 1;
                }
                if j < n && haystack[j] == b'"' {
                    let start = j + 1;
                    let mut p = start;
                    while p < n {
                        if haystack[p] == b'\\' {
                            p += 2;
                            continue;
                        }
                        if haystack[p] == b'"' {
                            return Some(&haystack[start..p]);
                        }
                        p += 1;
                    }
                }
            }
        }
        i += 1;
    }
    None
}

fn contains_bytes(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || needle.len() > haystack.len() {
        return false;
    }
    let mut i = 0;
    while i + needle.len() <= haystack.len() {
        if &haystack[i..i + needle.len()] == needle {
            return true;
        }
        i += 1;
    }
    false
}

fn save_mode(bytes: &[u8]) {
    let n = if bytes.len() > 32 { 32 } else { bytes.len() };
    unsafe {
        let dst = (&raw mut SAVED_MODE) as *mut u8;
        core::ptr::copy_nonoverlapping(bytes.as_ptr(), dst, n);
        SAVED_MODE_LEN = n;
    }
}

fn save_text(bytes: &[u8]) {
    let n = if bytes.len() > 1024 { 1024 } else { bytes.len() };
    unsafe {
        let dst = (&raw mut SAVED_TEXT) as *mut u8;
        core::ptr::copy_nonoverlapping(bytes.as_ptr(), dst, n);
        SAVED_TEXT_LEN = n;
    }
}

#[no_mangle]
pub extern "C" fn invoke(offset: u32, length: u32) -> *const u32 {
    let input = unsafe { core::slice::from_raw_parts(offset as *const u8, length as usize) };
    let mode = find_json_string_raw(input, b"mode").unwrap_or(b"");
    let text = find_json_string_raw(input, b"text").unwrap_or(b"");

    save_mode(mode);
    save_text(text);
    unsafe {
        STEP_COUNT = 1;
    }

    let mut w = Writer::new();
    if mode == b"direct" {
        w.push_bytes(b"{\"text\":");
        w.push_json_string_raw(text);
        w.push_bytes(b",\"steps\":1}");
        return reply(0, w.pos);
    }
    if mode == b"yield_read" || mode == b"multi_step" {
        w.push_bytes(b"{\"operation\":\"state.read\",\"input\":{\"key\":");
        w.push_json_string_raw(text);
        w.push_bytes(b"}}");
        return reply(1, w.pos);
    }
    if mode == b"plugin_error" {
        w.push_bytes(b"{\"code\":\"example.conformance/not_found\",\"message\":");
        w.push_json_string_raw(text);
        w.push_bytes(b"}");
        return reply(2, w.pos);
    }
    if mode == b"foreign_error" {
        w.push_bytes(b"{\"code\":\"other.plugin/spoof\",\"message\":");
        w.push_json_string_raw(text);
        w.push_bytes(b"}");
        return reply(2, w.pos);
    }
    if mode == b"undeclared_host_op" {
        w.push_bytes(b"{\"operation\":\"thread.command\",\"input\":{\"command\":\"noop\"}}");
        return reply(1, w.pos);
    }
    if mode == b"bad_schema" {
        w.push_bytes(b"{\"wrongField\":");
        w.push_json_string_raw(text);
        w.push_bytes(b"}");
        return reply(0, w.pos);
    }

    w.push_bytes(b"{\"code\":\"example.conformance/unknown_mode\",\"message\":\"Unknown mode.\"}");
    reply(2, w.pos)
}

#[no_mangle]
pub extern "C" fn resume(offset: u32, length: u32) -> *const u32 {
    let input = unsafe { core::slice::from_raw_parts(offset as *const u8, length as usize) };
    let step = unsafe {
        STEP_COUNT += 1;
        STEP_COUNT
    };

    let mut w = Writer::new();
    if contains_bytes(input, b"\"error\"") {
        let msg = find_json_string_raw(input, b"message").unwrap_or(b"Host error");
        w.push_bytes(b"{\"code\":\"example.conformance/host_error\",\"message\":");
        w.push_json_string_raw(msg);
        w.push_bytes(b"}");
        return reply(2, w.pos);
    }

    let mode = unsafe { core::slice::from_raw_parts((&raw const SAVED_MODE) as *const u8, SAVED_MODE_LEN) };
    if mode == b"multi_step" && step == 2 {
        let val = find_json_string_raw(input, b"value").unwrap_or(b"");
        save_text(val);
        let saved = unsafe { core::slice::from_raw_parts((&raw const SAVED_TEXT) as *const u8, SAVED_TEXT_LEN) };
        w.push_bytes(b"{\"operation\":\"state.write\",\"input\":{\"key\":\"last\",\"value\":");
        w.push_json_string_raw(saved);
        w.push_bytes(b"}}");
        return reply(1, w.pos);
    }
    if mode == b"multi_step" && step == 3 {
        let saved = unsafe { core::slice::from_raw_parts((&raw const SAVED_TEXT) as *const u8, SAVED_TEXT_LEN) };
        w.push_bytes(b"{\"text\":");
        w.push_json_string_raw(saved);
        w.push_bytes(b",\"steps\":3}");
        return reply(0, w.pos);
    }

    let val = find_json_string_raw(input, b"value").unwrap_or(b"");
    w.push_bytes(b"{\"text\":");
    w.push_json_string_raw(val);
    w.push_bytes(b",\"steps\":2}");
    reply(0, w.pos)
}
