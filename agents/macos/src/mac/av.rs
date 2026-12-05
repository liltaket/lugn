//! Is a camera in use? CoreMediaIO's "running somewhere" flag per device,
//! pushed by property listeners. Only the boolean; never a frame or a name.
use super::ffi::{self, AudioObjectPropertyAddress as Address};
use crate::state::Event;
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
fn devices() -> Option<Vec<u32>> {
    let address = address(ffi::CMIO_DEVICES);
    let mut size = 0u32;
    if unsafe {
        ffi::CMIOObjectGetPropertyDataSize(
            ffi::SYSTEM_OBJECT,
            &address,
            0,
            std::ptr::null(),
            &mut size,
        )
    } != 0
    {
        return None;
    }
    let mut ids = vec![0u32; size as usize / 4];
    let mut used = 0u32;
    let result = unsafe {
        ffi::CMIOObjectGetPropertyData(
            ffi::SYSTEM_OBJECT,
            &address,
            0,
            std::ptr::null(),
            ids.len() as u32 * 4,
            &mut used,
            ids.as_mut_ptr() as *mut c_void,
        )
    };
    (result == 0).then(|| {
        ids.truncate(used as usize / 4);
        ids
    })
}
fn running(device: u32) -> bool {
    let address = address(ffi::CMIO_DEVICE_RUNNING_SOMEWHERE);
    let mut value = 0u32;
    let mut used = 0u32;
    let result = unsafe {
        ffi::CMIOObjectGetPropertyData(
            device,
            &address,
            0,
            std::ptr::null(),
            4,
            &mut used,
            &mut value as *mut _ as *mut c_void,
        )
    };
    result == 0 && value != 0
}
extern "C" fn changed(_: u32, _: u32, _: *const Address, _: *mut c_void) -> i32 {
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
    listened: HashSet<u32>,
}
impl State {
    fn refresh(&mut self) {
        let Some(ids) = devices() else {
            let _ = self.events.send(Event::Camera(None));
            return;
        };
        let current: HashSet<u32> = ids.iter().copied().collect();
        for id in current.difference(&self.listened.clone()) {
            unsafe {
                ffi::CMIOObjectAddPropertyListener(
                    *id,
                    &address(ffi::CMIO_DEVICE_RUNNING_SOMEWHERE),
                    changed,
                    std::ptr::null_mut(),
                )
            };
            self.listened.insert(*id);
        }
        for id in self.listened.clone().difference(&current) {
            unsafe {
                ffi::CMIOObjectRemovePropertyListener(
                    *id,
                    &address(ffi::CMIO_DEVICE_RUNNING_SOMEWHERE),
                    changed,
                    std::ptr::null_mut(),
                )
            };
            self.listened.remove(id);
        }
        let _ = self
            .events
            .send(Event::Camera(Some(ids.iter().any(|id| running(*id)))));
    }
}
pub struct Camera;
impl Camera {
    pub fn start(events: UnboundedSender<Event>) -> Self {
        let mut state = State {
            events,
            listened: HashSet::new(),
        };
        ACTIVE.store(true, Ordering::SeqCst);
        unsafe {
            ffi::CMIOObjectAddPropertyListener(
                ffi::SYSTEM_OBJECT,
                &address(ffi::CMIO_DEVICES),
                changed,
                std::ptr::null_mut(),
            )
        };
        state.refresh();
        STATE.with(|s| *s.borrow_mut() = Some(state));
        Self
    }
}
impl Drop for Camera {
    fn drop(&mut self) {
        ACTIVE.store(false, Ordering::SeqCst);
        unsafe {
            ffi::CMIOObjectRemovePropertyListener(
                ffi::SYSTEM_OBJECT,
                &address(ffi::CMIO_DEVICES),
                changed,
                std::ptr::null_mut(),
            )
        };
        STATE.with(|s| {
            if let Some(state) = s.borrow_mut().take() {
                for id in state.listened {
                    unsafe {
                        ffi::CMIOObjectRemovePropertyListener(
                            id,
                            &address(ffi::CMIO_DEVICE_RUNNING_SOMEWHERE),
                            changed,
                            std::ptr::null_mut(),
                        )
                    };
                }
            }
        });
    }
}
