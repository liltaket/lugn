//! The network: where am I (a signal, always on) and is there a route (an
//! observation, only while active). Driven by SCDynamicStore change
//! notifications, which the kernel delivers; there is no timer.
use super::ffi;
use crate::{home::Network as Addresses, platform::Signal, state::Event};
use core_foundation::array::CFArray;
use core_foundation::runloop::{CFRunLoop, kCFRunLoopDefaultMode};
use core_foundation::string::CFString;
use std::net::Ipv4Addr;
use system_configuration::dynamic_store::{SCDynamicStore, SCDynamicStoreBuilder};
use tokio::sync::mpsc::UnboundedSender;

/// Primary-interface IPv4 addresses and the default gateway, from the OS.
pub fn current(want_gateway: bool) -> (Addresses, bool) {
    let mut addresses = Vec::new();
    let mut ifaddrs: *mut libc::ifaddrs = std::ptr::null_mut();
    if unsafe { libc::getifaddrs(&mut ifaddrs) } == 0 {
        let mut cursor = ifaddrs;
        while !cursor.is_null() {
            let entry = unsafe { &*cursor };
            let flags = entry.ifa_flags as i32;
            let name = unsafe { std::ffi::CStr::from_ptr(entry.ifa_name) }.to_string_lossy();
            let up = flags & libc::IFF_UP != 0 && flags & libc::IFF_LOOPBACK == 0;
            // utun is a VPN (Tailscale); it never says where we physically are.
            if up && !name.starts_with("utun") && !entry.ifa_addr.is_null() {
                let family = unsafe { (*entry.ifa_addr).sa_family } as i32;
                if family == libc::AF_INET {
                    let sin = unsafe { &*(entry.ifa_addr as *const libc::sockaddr_in) };
                    let ip = Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
                    if !ip.is_link_local() && !ip.is_loopback() {
                        addresses.push(ip);
                    }
                }
            }
            cursor = entry.ifa_next;
        }
        unsafe { libc::freeifaddrs(ifaddrs) };
    }
    let (gateway, has_route) = default_route(want_gateway);
    (Addresses { addresses, gateway }, has_route)
}
fn default_route(want_gateway: bool) -> (Option<Ipv4Addr>, bool) {
    let Some(store) = SCDynamicStoreBuilder::new("lugn-macos-agent").build() else {
        return (None, false);
    };
    let Some(plist) = store.get(CFString::new("State:/Network/Global/IPv4")) else {
        return (None, false);
    };
    let raw = plist.as_CFTypeRef();
    let is_dict = unsafe { core_foundation_sys::base::CFGetTypeID(raw) }
        == unsafe { core_foundation_sys::dictionary::CFDictionaryGetTypeID() };
    if !is_dict {
        return (None, false);
    }
    let gateway = want_gateway
        .then(|| unsafe { super::cf::dict_string(raw as _, "Router") })
        .flatten()
        .and_then(|s| s.parse().ok());
    (gateway, true)
}
struct Notify(Box<dyn Fn()>);
fn callout(_store: SCDynamicStore, _changed: CFArray<CFString>, info: &mut Notify) {
    (info.0)()
}
fn watch(
    callback: impl Fn() + 'static,
) -> (SCDynamicStore, core_foundation::runloop::CFRunLoopSource) {
    use system_configuration::dynamic_store::SCDynamicStoreCallBackContext;
    let store = SCDynamicStoreBuilder::new("lugn-macos-agent")
        .callback_context(SCDynamicStoreCallBackContext {
            callout,
            info: Notify(Box::new(callback)),
        })
        .build()
        .expect("SCDynamicStore");
    let keys = CFArray::from_CFTypes(&[CFString::new("State:/Network/Global/IPv4")]);
    let patterns = CFArray::from_CFTypes(&[CFString::new("State:/Network/Interface/.*/IPv4")]);
    store.set_notification_keys(&keys, &patterns);
    let source = store
        .create_run_loop_source()
        .expect("network run loop source");
    CFRunLoop::get_current().add_source(&source, unsafe { kCFRunLoopDefaultMode });
    (store, source)
}
/// Always on: tells the coordinator where the machine is.
pub struct Network {
    _store: SCDynamicStore,
    source: core_foundation::runloop::CFRunLoopSource,
}
impl Network {
    pub fn start(signals: UnboundedSender<Signal>, gateway: bool) -> Self {
        let send = move || {
            let (network, _) = current(gateway);
            let _ = signals.send(Signal::Network(network));
        };
        send();
        let (store, source) = watch(send);
        Self {
            _store: store,
            source,
        }
    }
}
impl Drop for Network {
    fn drop(&mut self) {
        CFRunLoop::get_current().remove_source(&self.source, unsafe { kCFRunLoopDefaultMode });
    }
}
/// While active: `network_online` follows the default route.
pub struct Report {
    _store: SCDynamicStore,
    source: core_foundation::runloop::CFRunLoopSource,
}
impl Report {
    pub fn start(events: UnboundedSender<Event>) -> Self {
        let send = move || {
            let (_, route) = current(false);
            let _ = events.send(Event::Network(Some(route)));
        };
        send();
        let (store, source) = watch(send);
        Self {
            _store: store,
            source,
        }
    }
}
impl Drop for Report {
    fn drop(&mut self) {
        CFRunLoop::get_current().remove_source(&self.source, unsafe { kCFRunLoopDefaultMode });
    }
}
#[allow(dead_code)]
fn _unused(_: ffi::CGRect) {}
