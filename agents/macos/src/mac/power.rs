//! Power: sleep/wake (a supervisor, always on) and the machine's own facts
//! (battery, lid, external displays; only while active). All of it is pushed by
//! the OS: IOKit notification sources on the run loop, no timers.
use super::{cf, ffi};
use crate::{
    platform::{Signal, SleepAck},
    state::{Event, Power as PowerFacts},
};
use core_foundation::base::{CFType, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::runloop::{CFRunLoop, CFRunLoopSource, kCFRunLoopDefaultMode};
use core_foundation::string::CFString;
use core_foundation_sys::array::{CFArrayGetCount, CFArrayGetValueAtIndex};
use core_foundation_sys::base::CFRelease;
use std::ffi::c_void;
use std::sync::atomic::{AtomicU32, Ordering};
use tokio::sync::mpsc::UnboundedSender;

struct SleepContext {
    signals: UnboundedSender<Signal>,
    root_port: AtomicU32,
}
/// Always on: system sleep and wake.
pub struct Power {
    context: *mut SleepContext,
    port: ffi::IONotificationPortRef,
    notifier: ffi::io_object_t,
    root_port: ffi::io_connect_t,
    source: CFRunLoopSource,
}
extern "C" fn sleep_callback(
    refcon: *mut c_void,
    _service: ffi::io_service_t,
    message: u32,
    arg: *mut c_void,
) {
    let context = unsafe { &*(refcon as *const SleepContext) };
    let root = context.root_port.load(Ordering::SeqCst);
    let id = arg as isize;
    match message {
        // Never veto: an agent has no business keeping a laptop awake.
        ffi::kIOMessageCanSystemSleep => unsafe {
            ffi::IOAllowPowerChange(root, id);
        },
        ffi::kIOMessageSystemWillSleep => {
            // The coordinator publishes `offline` first; it then drops the ack,
            // which lets the system continue. The system itself gives up
            // waiting after 30 s, so a stuck broker cannot block sleep.
            let ack = SleepAck::new(move || unsafe {
                ffi::IOAllowPowerChange(root, id);
            });
            if context.signals.send(Signal::WillSleep(ack)).is_err() {
                unsafe { ffi::IOAllowPowerChange(root, id) };
            }
        }
        ffi::kIOMessageSystemHasPoweredOn => {
            // A person is there once the display is on; a dark wake (Power Nap,
            // maintenance) keeps it dark. The OS does not reliably announce the
            // display coming on, so look twice after the wake, then rely on
            // the display notification (Arrival) if it comes later.
            let _ = context.signals.send(Signal::Woke { user: false });
            let signals = context.signals.clone();
            std::thread::spawn(move || {
                for wait in [1500, 4500] {
                    std::thread::sleep(std::time::Duration::from_millis(wait));
                    if display_awake() {
                        let _ = signals.send(Signal::UserArrived);
                        return;
                    }
                }
            });
        }
        _ => {}
    }
}
impl Power {
    pub fn start(signals: UnboundedSender<Signal>) -> Self {
        let context = Box::into_raw(Box::new(SleepContext {
            signals,
            root_port: AtomicU32::new(0),
        }));
        let mut port: ffi::IONotificationPortRef = std::ptr::null_mut();
        let mut notifier = 0;
        let root_port = unsafe {
            ffi::IORegisterForSystemPower(
                context as *mut c_void,
                &mut port,
                sleep_callback,
                &mut notifier,
            )
        };
        assert!(root_port != 0, "IORegisterForSystemPower failed");
        unsafe { (*context).root_port.store(root_port, Ordering::SeqCst) };
        let source = unsafe {
            CFRunLoopSource::wrap_under_get_rule(ffi::IONotificationPortGetRunLoopSource(port))
        };
        CFRunLoop::get_current().add_source(&source, unsafe { kCFRunLoopDefaultMode });
        Self {
            context,
            port,
            notifier,
            root_port,
            source,
        }
    }
}
impl Drop for Power {
    fn drop(&mut self) {
        CFRunLoop::get_current().remove_source(&self.source, unsafe { kCFRunLoopDefaultMode });
        unsafe {
            ffi::IODeregisterForSystemPower(&mut self.notifier);
            ffi::IOServiceClose(self.root_port);
            ffi::IONotificationPortDestroy(self.port);
            drop(Box::from_raw(self.context));
        }
    }
}
/// What the power sources say right now.
pub fn read_power() -> (Option<String>, PowerFacts) {
    let blob = unsafe { ffi::IOPSCopyPowerSourcesInfo() };
    if blob.is_null() {
        return (None, PowerFacts::default());
    }
    let provider = unsafe { ffi::IOPSGetProvidingPowerSourceType(blob) };
    let source = (!provider.is_null())
        .then(|| unsafe { CFString::wrap_under_get_rule(provider) }.to_string())
        .and_then(|s| match s.as_str() {
            "AC Power" => Some("ac".to_string()),
            "Battery Power" => Some("battery".to_string()),
            _ => None,
        });
    let mut facts = PowerFacts {
        source,
        ..PowerFacts::default()
    };
    let mut form = Some("desktop".to_string());
    let list = unsafe { ffi::IOPSCopyPowerSourcesList(blob) };
    if !list.is_null() {
        for index in 0..unsafe { CFArrayGetCount(list) } {
            let ps = unsafe { CFArrayGetValueAtIndex(list, index) };
            let desc = unsafe { ffi::IOPSGetPowerSourceDescription(blob, ps) };
            if unsafe { cf::dict_string(desc, "Type") }.as_deref() == Some("InternalBattery") {
                form = Some("laptop".into());
                let capacity = unsafe { cf::dict_i64(desc, "Current Capacity") };
                let max = unsafe { cf::dict_i64(desc, "Max Capacity") }
                    .unwrap_or(100)
                    .max(1);
                facts.battery_percent = capacity.map(|c| (c * 100 / max).clamp(0, 100) as u8);
                facts.charging = unsafe { cf::dict_bool(desc, "Is Charging") };
            }
        }
        unsafe { CFRelease(list as _) };
    }
    unsafe { CFRelease(blob) };
    (form, facts)
}
fn read_displays() -> (Option<u8>, Option<bool>) {
    let mut ids = [0u32; 16];
    let mut count = 0u32;
    if unsafe { ffi::CGGetActiveDisplayList(16, ids.as_mut_ptr(), &mut count) } != 0 {
        return (None, None);
    }
    let external = ids[..count as usize]
        .iter()
        .filter(|id| unsafe { ffi::CGDisplayIsBuiltin(**id) } == 0)
        .count();
    (Some(external as u8), None)
}
fn read_clamshell() -> Option<bool> {
    let matching = unsafe { ffi::IOServiceMatching(c"IOPMrootDomain".as_ptr()) };
    if matching.is_null() {
        return None;
    }
    let service = unsafe { ffi::IOServiceGetMatchingService(0, matching as _) };
    if service == 0 {
        return None;
    }
    let key = CFString::new("AppleClamshellState");
    let value = unsafe {
        ffi::IORegistryEntryCreateCFProperty(
            service,
            key.as_concrete_TypeRef(),
            std::ptr::null(),
            0,
        )
    };
    unsafe { ffi::IOObjectRelease(service) };
    if value.is_null() {
        return None;
    }
    unsafe { CFType::wrap_under_create_rule(value) }
        .downcast::<CFBoolean>()
        .map(bool::from)
}
struct FactsContext {
    events: UnboundedSender<Event>,
}
fn emit_power(events: &UnboundedSender<Event>) {
    let (form, facts) = read_power();
    let _ = events.send(Event::Form(form));
    let _ = events.send(Event::Power(facts));
}
fn emit_displays(events: &UnboundedSender<Event>) {
    let (external, _) = read_displays();
    let _ = events.send(Event::ExternalDisplays(external));
}
fn emit_clamshell(events: &UnboundedSender<Event>) {
    let _ = events.send(Event::LidClosed(read_clamshell()));
}
extern "C" fn power_source_callback(context: *mut c_void) {
    emit_power(&unsafe { &*(context as *const FactsContext) }.events);
}
extern "C" fn display_callback(_display: u32, _flags: u32, context: *mut c_void) {
    emit_displays(&unsafe { &*(context as *const FactsContext) }.events);
}
extern "C" fn clamshell_callback(
    context: *mut c_void,
    _service: ffi::io_service_t,
    message: u32,
    _arg: *mut c_void,
) {
    let events = &unsafe { &*(context as *const FactsContext) }.events;
    if std::env::var_os("LUGN_TRACE").is_some() {
        eprintln!("root domain message {message:#x}");
    }
    // The root domain announces every power change (lid, display, user
    // activity); the cheap reads below say which one it was.
    emit_clamshell(events);
    emit_display_awake(events);
}
pub fn display_awake() -> bool {
    unsafe { ffi::CGDisplayIsAsleep(ffi::CGMainDisplayID()) == 0 }
}
fn emit_display_awake(events: &UnboundedSender<Event>) {
    let _ = events.send(Event::DisplayAwake(Some(display_awake())));
}
/// While active: battery and power source, external displays, lid.
pub struct Facts {
    context: *mut FactsContext,
    power_source: CFRunLoopSource,
    clamshell: Option<(
        ffi::IONotificationPortRef,
        ffi::io_object_t,
        CFRunLoopSource,
    )>,
}
impl Facts {
    pub fn start(events: UnboundedSender<Event>) -> Self {
        let context = Box::into_raw(Box::new(FactsContext {
            events: events.clone(),
        }));
        emit_power(&events);
        emit_displays(&events);
        emit_clamshell(&events);
        let power_source = unsafe {
            CFRunLoopSource::wrap_under_create_rule(ffi::IOPSNotificationCreateRunLoopSource(
                power_source_callback,
                context as *mut c_void,
            ))
        };
        CFRunLoop::get_current().add_source(&power_source, unsafe { kCFRunLoopDefaultMode });
        unsafe {
            ffi::CGDisplayRegisterReconfigurationCallback(display_callback, context as *mut c_void)
        };
        let clamshell = (|| {
            let matching = unsafe { ffi::IOServiceMatching(c"IOPMrootDomain".as_ptr()) };
            let service = unsafe { ffi::IOServiceGetMatchingService(0, matching as _) };
            if service == 0 {
                return None;
            }
            let port = unsafe { ffi::IONotificationPortCreate(0) };
            let source = unsafe {
                CFRunLoopSource::wrap_under_get_rule(ffi::IONotificationPortGetRunLoopSource(port))
            };
            CFRunLoop::get_current().add_source(&source, unsafe { kCFRunLoopDefaultMode });
            let mut notifier = 0;
            let result = unsafe {
                ffi::IOServiceAddInterestNotification(
                    port,
                    service,
                    c"IOGeneralInterest".as_ptr(),
                    clamshell_callback,
                    context as *mut c_void,
                    &mut notifier,
                )
            };
            unsafe { ffi::IOObjectRelease(service) };
            (result == 0).then_some((port, notifier, source))
        })();
        Self {
            context,
            power_source,
            clamshell,
        }
    }
}
impl Drop for Facts {
    fn drop(&mut self) {
        let run_loop = CFRunLoop::get_current();
        run_loop.remove_source(&self.power_source, unsafe { kCFRunLoopDefaultMode });
        unsafe {
            ffi::CGDisplayRemoveReconfigurationCallback(
                display_callback,
                self.context as *mut c_void,
            );
        }
        if let Some((port, notifier, source)) = self.clamshell.take() {
            run_loop.remove_source(&source, unsafe { kCFRunLoopDefaultMode });
            unsafe {
                ffi::IOObjectRelease(notifier);
                ffi::IONotificationPortDestroy(port);
            }
        }
        unsafe { drop(Box::from_raw(self.context)) };
    }
}
