//! Small, careful Core Foundation helpers (get-rule values, no ownership leaks).
use core_foundation::base::{CFType, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::number::CFNumber;
use core_foundation::string::CFString;
use core_foundation_sys::base::CFTypeRef;
use core_foundation_sys::dictionary::{CFDictionaryGetValue, CFDictionaryRef};

/// Borrow a value from a dictionary by string key (no retain count change).
pub unsafe fn dict_value(dict: CFDictionaryRef, key: &str) -> Option<CFType> {
    if dict.is_null() {
        return None;
    }
    let key = CFString::new(key);
    let value = unsafe { CFDictionaryGetValue(dict, key.as_concrete_TypeRef() as *const _) };
    if value.is_null() {
        None
    } else {
        Some(unsafe { CFType::wrap_under_get_rule(value as CFTypeRef) })
    }
}
pub unsafe fn dict_bool(dict: CFDictionaryRef, key: &str) -> Option<bool> {
    unsafe { dict_value(dict, key) }
        .and_then(|v| v.downcast::<CFBoolean>())
        .map(bool::from)
}
pub unsafe fn dict_i64(dict: CFDictionaryRef, key: &str) -> Option<i64> {
    unsafe { dict_value(dict, key) }
        .and_then(|v| v.downcast::<CFNumber>())
        .and_then(|n| n.to_i64())
}
pub unsafe fn dict_string(dict: CFDictionaryRef, key: &str) -> Option<String> {
    unsafe { dict_value(dict, key) }
        .and_then(|v| v.downcast::<CFString>())
        .map(|s| s.to_string())
}
/// A nested dictionary, borrowed from `dict` (valid while `dict` is).
pub unsafe fn dict_dict(dict: CFDictionaryRef, key: &str) -> Option<CFDictionaryRef> {
    let value = unsafe { dict_value(dict, key) }?;
    let raw = value.as_CFTypeRef();
    (unsafe { core_foundation_sys::base::CFGetTypeID(raw) }
        == unsafe { core_foundation_sys::dictionary::CFDictionaryGetTypeID() })
    .then_some(raw as CFDictionaryRef)
}
