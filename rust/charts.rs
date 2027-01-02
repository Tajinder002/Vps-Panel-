//! Peak-preserving display indices. Hover values and statistics use the full history.
#![no_std]
use core::ptr::addr_of_mut;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! { core::arch::wasm32::unreachable() }

const LIMIT: usize = 16384;
const BUCKETS: usize = 112;
static mut VALUES: [f64; LIMIT] = [0.0; LIMIT];
static mut INDICES: [u32; BUCKETS * 2 + 2] = [0; BUCKETS * 2 + 2];

#[no_mangle]
pub extern "C" fn values() -> *mut f64 { addr_of_mut!(VALUES).cast() }
#[no_mangle]
pub extern "C" fn indices() -> *mut u32 { addr_of_mut!(INDICES).cast() }

#[no_mangle]
pub extern "C" fn select(n: usize) -> usize {
    if n > LIMIT || n <= BUCKETS * 2 + 2 { return 0; }
    // SAFETY: a single synchronous JS caller fills VALUES before this call.
    // Indices are bounded by n and each of the 112 buckets emits at most two.
    unsafe {
        INDICES[0] = 0;
        let mut used = 1;
        for bucket in 0..BUCKETS {
            let first = 1 + bucket * (n-2) / BUCKETS;
            let end = 1 + (bucket+1) * (n-2) / BUCKETS;
            let (mut low, mut high) = (first, first);
            for i in first+1..end {
                if VALUES[i] < VALUES[low] { low = i; }
                if VALUES[i] > VALUES[high] { high = i; }
            }
            INDICES[used] = low.min(high) as u32;
            used += 1;
            if low != high {
                INDICES[used] = low.max(high) as u32;
                used += 1;
            }
        }
        INDICES[used] = (n-1) as u32;
        used + 1
    }
}
