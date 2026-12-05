//! macOS side of the agent. Everything here runs on the main thread inside a
//! CFRunLoop and reports through channels; nothing polls on a timer.
//!
//! Two layers:
//! - *Supervisors* stay registered for the life of the process because they are
//!   what wakes a passive agent: the network (am I home?) and power (sleep and
//!   wake, display on).
//! - *Collectors* observe the desktop and exist only while the agent is active.
//!   Passive means they are dropped, which unregisters every observer.
mod audio;
mod av;
mod cf;
mod ffi;
mod network;
mod power;
mod sampler;
mod workspace;

use crate::{
    config::Config,
    idle::Sampler,
    platform::{Channels, Platform},
    state::Event,
};
use std::cell::RefCell;
use std::ffi::c_void;
use std::sync::Arc;
use tokio::sync::mpsc::UnboundedSender;

pub struct Mac {
    channels: Channels,
    settings: Settings,
    sampler: Arc<sampler::MacSampler>,
}
#[derive(Clone)]
pub struct Settings {
    pub report_camera_microphone: bool,
    pub network_gateways: bool,
}
struct Hub {
    _supervisors: (network::Network, power::Power, workspace::Arrival),
    collectors: Option<Collectors>,
}
struct Collectors {
    _workspace: workspace::Workspace,
    _power: power::Facts,
    _audio: audio::Audio,
    _av: Option<av::Camera>,
    _network: network::Report,
}
thread_local! { static HUB: RefCell<Option<Hub>> = const { RefCell::new(None) }; }
thread_local! { static CONTEXT: RefCell<Option<(UnboundedSender<Event>, Settings)>> = const { RefCell::new(None) }; }

impl Mac {
    pub fn new(config: &Config, channels: Channels) -> Arc<Self> {
        Arc::new(Self {
            channels,
            settings: Settings {
                report_camera_microphone: config.report_camera_microphone,
                network_gateways: !config.home.gateways.is_empty(),
            },
            sampler: Arc::new(sampler::MacSampler::new(&config.ignore_idle_blockers)),
        })
    }
    /// Registers the supervisors and runs the CFRunLoop until `stop_run_loop`.
    pub fn run_main_loop(&self) {
        // NSWorkspace delivers its notifications only to a process that is
        // connected to the window server; an accessory application (no Dock
        // icon, no menu) is that, and nothing more.
        if let Some(mtm) = objc2::MainThreadMarker::new() {
            use objc2_app_kit::{NSApplication, NSApplicationActivationPolicy};
            let app = NSApplication::sharedApplication(mtm);
            app.setActivationPolicy(NSApplicationActivationPolicy::Accessory);
        }
        CONTEXT.with(|c| {
            *c.borrow_mut() = Some((self.channels.events.clone(), self.settings.clone()))
        });
        let n = network::Network::start(
            self.channels.signals.clone(),
            self.settings.network_gateways,
        );
        let p = power::Power::start(self.channels.signals.clone());
        let a = workspace::Arrival::start(self.channels.signals.clone());
        let supervisors = (n, p, a);
        HUB.with(|h| {
            *h.borrow_mut() = Some(Hub {
                _supervisors: supervisors,
                collectors: None,
            })
        });
        core_foundation::runloop::CFRunLoop::run_current();
        HUB.with(|h| *h.borrow_mut() = None);
    }
    pub fn stop_run_loop(&self) {
        // CFRunLoopStop is safe to call from any thread.
        core_foundation::runloop::CFRunLoop::get_main().stop();
    }
}
impl Platform for Mac {
    fn set_collecting(&self, on: bool) {
        // Collectors must be created and dropped on the thread that runs the loop.
        let work: Box<Box<dyn FnOnce() + Send>> = Box::new(Box::new(move || apply(on)));
        extern "C" fn run(context: *mut c_void) {
            let work = unsafe { Box::from_raw(context as *mut Box<dyn FnOnce() + Send>) };
            work();
        }
        unsafe {
            ffi::dispatch_async_f(
                &ffi::_dispatch_main_q as *const c_void,
                Box::into_raw(work) as *mut c_void,
                run,
            )
        };
    }
    fn sampler(&self) -> Arc<dyn Sampler> {
        self.sampler.clone()
    }
}
fn apply(on: bool) {
    let Some((events, settings)) = CONTEXT.with(|c| c.borrow().clone()) else {
        return;
    };
    HUB.with(|h| {
        let mut hub = h.borrow_mut();
        let Some(hub) = hub.as_mut() else { return };
        if on && hub.collectors.is_none() {
            let w = workspace::Workspace::start(events.clone());
            let p = power::Facts::start(events.clone());
            let a = audio::Audio::start(events.clone(), settings.report_camera_microphone);
            let c = settings
                .report_camera_microphone
                .then(|| av::Camera::start(events.clone()));
            let n = network::Report::start(events.clone());
            hub.collectors = Some(Collectors {
                _workspace: w,
                _power: p,
                _audio: a,
                _av: c,
                _network: n,
            });
        } else if !on {
            hub.collectors = None;
        }
    });
}
