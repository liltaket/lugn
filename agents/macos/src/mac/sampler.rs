use super::{cf, ffi};
use crate::idle::Sampler;
use core_foundation_sys::array::{CFArrayGetCount, CFArrayGetValueAtIndex};
use core_foundation_sys::base::CFRelease;
use core_foundation_sys::dictionary::{
    CFDictionaryGetCount, CFDictionaryGetKeysAndValues, CFDictionaryRef,
};
use std::ffi::c_void;

pub struct MacSampler {
    ignore: Vec<String>,
}
impl MacSampler {
    pub fn new(ignore: &[String]) -> Self {
        Self {
            ignore: ignore.iter().map(|s| s.to_lowercase()).collect(),
        }
    }
}
impl Sampler for MacSampler {
    fn input_idle_ms(&self) -> Option<u64> {
        // Thread-safe, needs no permission and does not wake anything.
        let seconds = unsafe {
            ffi::CGEventSourceSecondsSinceLastEventType(
                ffi::kCGEventSourceStateCombinedSessionState,
                ffi::kCGAnyInputEventType,
            )
        };
        (seconds.is_finite() && seconds >= 0.0).then_some((seconds * 1000.0) as u64)
    }
    fn display_awake(&self) -> Option<bool> {
        Some(super::power::display_awake())
    }
    fn blocks_idle(&self) -> bool {
        // A playing video, a call or a presentation holds the display awake.
        let mut by_process: CFDictionaryRef = std::ptr::null();
        if unsafe { ffi::IOPMCopyAssertionsByProcess(&mut by_process) } != 0 || by_process.is_null()
        {
            return false;
        }
        let mut held = false;
        let count = unsafe { CFDictionaryGetCount(by_process) } as usize;
        let mut values: Vec<*const c_void> = vec![std::ptr::null(); count];
        unsafe {
            CFDictionaryGetKeysAndValues(by_process, std::ptr::null_mut(), values.as_mut_ptr())
        };
        'processes: for list in values {
            for index in 0..unsafe { CFArrayGetCount(list as _) } {
                let assertion =
                    unsafe { CFArrayGetValueAtIndex(list as _, index) } as CFDictionaryRef;
                if unsafe { cf::dict_string(assertion, "AssertType") }.as_deref()
                    != Some("PreventUserIdleDisplaySleep")
                {
                    continue;
                }
                let owner = unsafe { cf::dict_string(assertion, "Process Name") }
                    .unwrap_or_default()
                    .to_lowercase();
                if !self.ignore.contains(&owner) {
                    held = true;
                    break 'processes;
                }
            }
        }
        unsafe { CFRelease(by_process as _) };
        held
    }
}
