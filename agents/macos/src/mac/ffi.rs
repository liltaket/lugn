//! The few C entry points the agent needs, declared by hand: IOKit power,
//! CoreGraphics session/display/idle, CoreAudio and CoreMediaIO property
//! listeners, and libdispatch's main queue. All of them need no permission.
#![allow(
    non_snake_case,
    non_camel_case_types,
    non_upper_case_globals,
    dead_code
)]
use core_foundation_sys::{
    array::CFArrayRef, base::CFTypeRef, dictionary::CFDictionaryRef, runloop::CFRunLoopSourceRef,
    string::CFStringRef,
};
use std::ffi::{c_char, c_void};

pub type io_object_t = u32;
pub type io_service_t = u32;
pub type io_connect_t = u32;
pub type IONotificationPortRef = *mut c_void;
pub type IOServiceInterestCallback =
    extern "C" fn(refcon: *mut c_void, service: io_service_t, message_type: u32, arg: *mut c_void);

pub const kIOMessageCanSystemSleep: u32 = 0xE000_0270;
pub const kIOMessageSystemWillSleep: u32 = 0xE000_0280;
pub const kIOMessageSystemWillNotSleep: u32 = 0xE000_0290;
pub const kIOMessageSystemHasPoweredOn: u32 = 0xE000_0300;

#[link(name = "IOKit", kind = "framework")]
unsafe extern "C" {
    pub fn IORegisterForSystemPower(
        refcon: *mut c_void,
        notify_port: *mut IONotificationPortRef,
        callback: IOServiceInterestCallback,
        notifier: *mut io_object_t,
    ) -> io_connect_t;
    pub fn IODeregisterForSystemPower(notifier: *mut io_object_t) -> i32;
    pub fn IOAllowPowerChange(kernel_port: io_connect_t, notification_id: isize) -> i32;
    pub fn IOServiceClose(connect: io_connect_t) -> i32;
    pub fn IONotificationPortGetRunLoopSource(port: IONotificationPortRef) -> CFRunLoopSourceRef;
    pub fn IONotificationPortDestroy(port: IONotificationPortRef);
    pub fn IONotificationPortCreate(main_port: u32) -> IONotificationPortRef;
    pub fn IOServiceMatching(
        name: *const c_char,
    ) -> core_foundation_sys::dictionary::CFMutableDictionaryRef;
    pub fn IOServiceGetMatchingService(main_port: u32, matching: CFDictionaryRef) -> io_service_t;
    pub fn IOServiceAddInterestNotification(
        port: IONotificationPortRef,
        service: io_service_t,
        interest_type: *const c_char,
        callback: IOServiceInterestCallback,
        refcon: *mut c_void,
        notifier: *mut io_object_t,
    ) -> i32;
    pub fn IORegistryEntryCreateCFProperty(
        entry: io_service_t,
        key: CFStringRef,
        allocator: *const c_void,
        options: u32,
    ) -> CFTypeRef;
    pub fn IOObjectRelease(object: io_object_t) -> i32;
    pub fn IOPSNotificationCreateRunLoopSource(
        callback: extern "C" fn(*mut c_void),
        context: *mut c_void,
    ) -> CFRunLoopSourceRef;
    pub fn IOPSCopyPowerSourcesInfo() -> CFTypeRef;
    pub fn IOPSCopyPowerSourcesList(blob: CFTypeRef) -> CFArrayRef;
    pub fn IOPSGetPowerSourceDescription(blob: CFTypeRef, source: CFTypeRef) -> CFDictionaryRef;
    pub fn IOPSGetProvidingPowerSourceType(blob: CFTypeRef) -> CFStringRef;
    pub fn IOPMCopyAssertionsStatus(out: *mut CFDictionaryRef) -> i32;
    pub fn IOPMCopyAssertionsByProcess(out: *mut CFDictionaryRef) -> i32;
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    pub fn CGEventSourceSecondsSinceLastEventType(state: i32, event_type: u32) -> f64;
    pub fn CGSessionCopyCurrentDictionary() -> CFDictionaryRef;
    pub fn CGMainDisplayID() -> u32;
    pub fn CGDisplayIsAsleep(display: u32) -> u32;
    pub fn CGDisplayIsBuiltin(display: u32) -> u32;
    pub fn CGGetActiveDisplayList(max: u32, displays: *mut u32, count: *mut u32) -> i32;
    pub fn CGDisplayBounds(display: u32) -> CGRect;
    pub fn CGDisplayRegisterReconfigurationCallback(
        callback: extern "C" fn(display: u32, flags: u32, user: *mut c_void),
        user: *mut c_void,
    ) -> i32;
    pub fn CGDisplayRemoveReconfigurationCallback(
        callback: extern "C" fn(display: u32, flags: u32, user: *mut c_void),
        user: *mut c_void,
    ) -> i32;
    pub fn CGWindowListCopyWindowInfo(option: u32, relative_to: u32) -> CFArrayRef;
}
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct CGPoint {
    pub x: f64,
    pub y: f64,
}
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct CGSize {
    pub width: f64,
    pub height: f64,
}
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct CGRect {
    pub origin: CGPoint,
    pub size: CGSize,
}
pub const kCGAnyInputEventType: u32 = u32::MAX;
pub const kCGEventSourceStateCombinedSessionState: i32 = 0;
pub const kCGWindowListOptionOnScreenOnly: u32 = 1;
pub const kCGWindowListExcludeDesktopElements: u32 = 16;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct AudioObjectPropertyAddress {
    pub selector: u32,
    pub scope: u32,
    pub element: u32,
}
pub type AudioObjectPropertyListenerProc = extern "C" fn(
    object: u32,
    count: u32,
    addresses: *const AudioObjectPropertyAddress,
    client: *mut c_void,
) -> i32;
pub const fn fourcc(code: &[u8; 4]) -> u32 {
    ((code[0] as u32) << 24) | ((code[1] as u32) << 16) | ((code[2] as u32) << 8) | code[3] as u32
}
pub const SCOPE_GLOBAL: u32 = fourcc(b"glob");
pub const ELEMENT_MAIN: u32 = 0;
pub const SYSTEM_OBJECT: u32 = 1;
pub const AUDIO_PROCESS_LIST: u32 = fourcc(b"prs#");
pub const AUDIO_PROCESS_BUNDLE_ID: u32 = fourcc(b"pbid");
pub const AUDIO_PROCESS_RUNNING_OUTPUT: u32 = fourcc(b"piro");
pub const AUDIO_PROCESS_RUNNING_INPUT: u32 = fourcc(b"piri");
pub const CMIO_DEVICES: u32 = fourcc(b"dev#");
pub const CMIO_DEVICE_RUNNING_SOMEWHERE: u32 = fourcc(b"gone");

#[link(name = "CoreAudio", kind = "framework")]
unsafe extern "C" {
    pub fn AudioObjectGetPropertyDataSize(
        object: u32,
        address: *const AudioObjectPropertyAddress,
        qualifier_size: u32,
        qualifier: *const c_void,
        size: *mut u32,
    ) -> i32;
    pub fn AudioObjectGetPropertyData(
        object: u32,
        address: *const AudioObjectPropertyAddress,
        qualifier_size: u32,
        qualifier: *const c_void,
        size: *mut u32,
        data: *mut c_void,
    ) -> i32;
    pub fn AudioObjectAddPropertyListener(
        object: u32,
        address: *const AudioObjectPropertyAddress,
        listener: AudioObjectPropertyListenerProc,
        client: *mut c_void,
    ) -> i32;
    pub fn AudioObjectRemovePropertyListener(
        object: u32,
        address: *const AudioObjectPropertyAddress,
        listener: AudioObjectPropertyListenerProc,
        client: *mut c_void,
    ) -> i32;
}
#[link(name = "CoreMediaIO", kind = "framework")]
unsafe extern "C" {
    pub fn CMIOObjectGetPropertyDataSize(
        object: u32,
        address: *const AudioObjectPropertyAddress,
        qualifier_size: u32,
        qualifier: *const c_void,
        size: *mut u32,
    ) -> i32;
    /// Unlike CoreAudio's twin, the buffer size and the bytes used are separate.
    pub fn CMIOObjectGetPropertyData(
        object: u32,
        address: *const AudioObjectPropertyAddress,
        qualifier_size: u32,
        qualifier: *const c_void,
        data_size: u32,
        data_used: *mut u32,
        data: *mut c_void,
    ) -> i32;
    pub fn CMIOObjectAddPropertyListener(
        object: u32,
        address: *const AudioObjectPropertyAddress,
        listener: AudioObjectPropertyListenerProc,
        client: *mut c_void,
    ) -> i32;
    pub fn CMIOObjectRemovePropertyListener(
        object: u32,
        address: *const AudioObjectPropertyAddress,
        listener: AudioObjectPropertyListenerProc,
        client: *mut c_void,
    ) -> i32;
}
unsafe extern "C" {
    pub static _dispatch_main_q: c_void;
    pub fn dispatch_async_f(
        queue: *const c_void,
        context: *mut c_void,
        work: extern "C" fn(*mut c_void),
    );
}
