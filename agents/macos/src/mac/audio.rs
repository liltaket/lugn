//! Which applications are producing (or capturing) sound, from CoreAudio's own
//! per-process objects (macOS 14.4+). Property listeners fire only when a
//! process starts or stops audio I/O. Like PipeWire stream state on Linux this
//! says a stream is running, not that anything is audible.
use super::ffi::{self, AudioObjectPropertyAddress as Address};
use crate::state::{Audio as AudioState, Event};
use core_foundation::base::TCFType;
use core_foundation::string::CFString;
use core_foundation_sys::string::CFStringRef;
use std::cell::RefCell;
use std::collections::HashSet;
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::mpsc::UnboundedSender;

static ACTIVE: AtomicBool = AtomicBool::new(false);
static PENDING: AtomicBool = AtomicBool::new(false);
thread_local! { static STATE: RefCell<Option<State>> = const { RefCell::new(None) }; }

fn address(selector: u32) -> Address {
    Address {
        selector,
        scope: ffi::SCOPE_GLOBAL,
        element: ffi::ELEMENT_MAIN,
    }
}
fn get_u32(object: u32, selector: u32) -> Option<u32> {
    let address = address(selector);
    let mut value = 0u32;
    let mut size = 4u32;
    let result = unsafe {
        ffi::AudioObjectGetPropertyData(
            object,
            &address,
            0,
            std::ptr::null(),
            &mut size,
            &mut value as *mut _ as *mut c_void,
        )
    };
    (result == 0).then_some(value)
}
fn get_ids(object: u32, selector: u32) -> Option<Vec<u32>> {
    let address = address(selector);
    let mut size = 0u32;
    if unsafe {
        ffi::AudioObjectGetPropertyDataSize(object, &address, 0, std::ptr::null(), &mut size)
    } != 0
    {
        return None;
    }
    let mut ids = vec![0u32; size as usize / 4];
    let mut size = ids.len() as u32 * 4;
    let result = unsafe {
        ffi::AudioObjectGetPropertyData(
            object,
            &address,
            0,
            std::ptr::null(),
            &mut size,
            ids.as_mut_ptr() as *mut c_void,
        )
    };
    (result == 0).then(|| {
        ids.truncate(size as usize / 4);
        ids
    })
}
fn get_string(object: u32, selector: u32) -> Option<String> {
    let address = address(selector);
    let mut value: CFStringRef = std::ptr::null();
    let mut size = std::mem::size_of::<CFStringRef>() as u32;
    let result = unsafe {
        ffi::AudioObjectGetPropertyData(
            object,
            &address,
            0,
            std::ptr::null(),
            &mut size,
            &mut value as *mut _ as *mut c_void,
        )
    };
    (result == 0 && !value.is_null())
        .then(|| unsafe { CFString::wrap_under_create_rule(value) }.to_string())
}
/// Helper processes report as the application that owns them.
pub fn normalize(bundle: &str) -> String {
    match bundle.find(".helper") {
        Some(index) => bundle[..index].to_string(),
        None => bundle.to_string(),
    }
}
extern "C" fn changed(_: u32, _: u32, _: *const Address, _: *mut c_void) -> i32 {
    // HAL thread: hand over to the main thread, coalescing bursts.
    if ACTIVE.load(Ordering::SeqCst) && !PENDING.swap(true, Ordering::SeqCst) {
        extern "C" fn run(_: *mut c_void) {
            PENDING.store(false, Ordering::SeqCst);
            STATE.with(|s| {
                if let Some(state) = s.borrow_mut().as_mut() {
                    state.refresh();
                }
            });
        }
        unsafe {
            ffi::dispatch_async_f(
                &ffi::_dispatch_main_q as *const c_void,
                std::ptr::null_mut(),
                run,
            )
        };
    }
    0
}
struct State {
    events: UnboundedSender<Event>,
    report_microphone: bool,
    listened: HashSet<u32>,
}
impl State {
    fn listen(&mut self, id: u32) {
        for selector in [
            ffi::AUDIO_PROCESS_RUNNING_OUTPUT,
            ffi::AUDIO_PROCESS_RUNNING_INPUT,
        ] {
            unsafe {
                ffi::AudioObjectAddPropertyListener(
                    id,
                    &address(selector),
                    changed,
                    std::ptr::null_mut(),
                )
            };
        }
        self.listened.insert(id);
    }
    fn forget(&mut self, id: u32) {
        for selector in [
            ffi::AUDIO_PROCESS_RUNNING_OUTPUT,
            ffi::AUDIO_PROCESS_RUNNING_INPUT,
        ] {
            unsafe {
                ffi::AudioObjectRemovePropertyListener(
                    id,
                    &address(selector),
                    changed,
                    std::ptr::null_mut(),
                )
            };
        }
        self.listened.remove(&id);
    }
    fn refresh(&mut self) {
        let Some(ids) = get_ids(ffi::SYSTEM_OBJECT, ffi::AUDIO_PROCESS_LIST) else {
            let _ = self.events.send(Event::Audio(None));
            if self.report_microphone {
                let _ = self.events.send(Event::Microphone(None));
            }
            return;
        };
        let current: HashSet<u32> = ids.iter().copied().collect();
        for id in current.difference(&self.listened.clone()) {
            self.listen(*id);
        }
        for id in self.listened.clone().difference(&current) {
            self.forget(*id);
        }
        let (mut playing, mut capturing) = (false, false);
        let mut applications = Vec::new();
        for id in ids {
            let output = get_u32(id, ffi::AUDIO_PROCESS_RUNNING_OUTPUT).unwrap_or(0) != 0;
            let input = get_u32(id, ffi::AUDIO_PROCESS_RUNNING_INPUT).unwrap_or(0) != 0;
            capturing |= input;
            if output {
                playing = true;
                if let Some(bundle) = get_string(id, ffi::AUDIO_PROCESS_BUNDLE_ID) {
                    applications.push(normalize(&bundle));
                }
            }
        }
        applications.sort();
        applications.dedup();
        applications.truncate(128);
        let _ = self.events.send(Event::Audio(Some(AudioState {
            playing,
            applications,
            roles: vec![],
        })));
        if self.report_microphone {
            let _ = self.events.send(Event::Microphone(Some(capturing)));
        }
    }
}
pub struct Audio;
impl Audio {
    pub fn start(events: UnboundedSender<Event>, report_microphone: bool) -> Self {
        let mut state = State {
            events,
            report_microphone,
            listened: HashSet::new(),
        };
        ACTIVE.store(true, Ordering::SeqCst);
        unsafe {
            ffi::AudioObjectAddPropertyListener(
                ffi::SYSTEM_OBJECT,
                &address(ffi::AUDIO_PROCESS_LIST),
                changed,
                std::ptr::null_mut(),
            )
        };
        state.refresh();
        STATE.with(|s| *s.borrow_mut() = Some(state));
        Self
    }
}
impl Drop for Audio {
    fn drop(&mut self) {
        ACTIVE.store(false, Ordering::SeqCst);
        unsafe {
            ffi::AudioObjectRemovePropertyListener(
                ffi::SYSTEM_OBJECT,
                &address(ffi::AUDIO_PROCESS_LIST),
                changed,
                std::ptr::null_mut(),
            )
        };
        STATE.with(|s| {
            if let Some(mut state) = s.borrow_mut().take() {
                for id in state.listened.clone() {
                    state.forget(id);
                }
            }
        });
    }
}
#[cfg(test)]
mod tests {
    use super::normalize;
    #[test]
    fn helper_processes_map_to_their_application() {
        assert_eq!(
            normalize("com.google.Chrome.helper.Renderer"),
            "com.google.Chrome"
        );
        assert_eq!(normalize("com.apple.Safari"), "com.apple.Safari");
    }
}
