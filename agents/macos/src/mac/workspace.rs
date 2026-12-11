//! The desktop as the window system reports it: which application is in front,
//! whether the screen is locked or the display asleep, and what Spotify and
//! Music announce. Every observer is a notification block on the main queue.
use super::{cf, ffi};
use crate::{
    platform::Signal,
    state::{Application, Event, Media},
};
use block2::RcBlock;
use core_foundation::array::CFArray;
use core_foundation::base::CFType;
use core_foundation::string::CFString;
use core_foundation_sys::array::{CFArrayGetCount, CFArrayGetValueAtIndex};
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, ProtocolObject};
use objc2::{MainThreadMarker, msg_send};
use objc2_app_kit::{NSRunningApplication, NSWorkspace};
use objc2_foundation::{
    NSDistributedNotificationCenter, NSNotification, NSNotificationCenter, NSNumber,
    NSObjectProtocol, NSOperationQueue, NSString,
};
use std::cell::RefCell;
use std::ptr::NonNull;
use std::rc::Rc;
use tokio::sync::mpsc::UnboundedSender;

type Token = Retained<ProtocolObject<dyn NSObjectProtocol>>;
const SPOTIFY: &str = "com.spotify.client";
const MUSIC: &str = "com.apple.Music";

fn observe(
    center: &NSNotificationCenter,
    name: &str,
    handler: impl Fn(&NSNotification) + 'static,
) -> Token {
    let name = NSString::from_str(name);
    let queue = NSOperationQueue::mainQueue();
    let block =
        RcBlock::new(move |note: NonNull<NSNotification>| handler(unsafe { note.as_ref() }));
    unsafe {
        center.addObserverForName_object_queue_usingBlock(Some(&name), None, Some(&queue), &block)
    }
}
fn user_info_string(note: &NSNotification, key: &str) -> Option<String> {
    let info = note.userInfo()?;
    let key = NSString::from_str(key);
    let value: Option<Retained<AnyObject>> = unsafe { msg_send![&*info, objectForKey: &**key] };
    let value = value?;
    value.downcast::<NSString>().ok().map(|s| s.to_string())
}
fn user_info_number(note: &NSNotification, key: &str) -> Option<f64> {
    let info = note.userInfo()?;
    let key = NSString::from_str(key);
    let value: Option<Retained<AnyObject>> = unsafe { msg_send![&*info, objectForKey: &**key] };
    value?.downcast::<NSNumber>().ok().map(|n| n.doubleValue())
}
fn running(bundle: &str) -> bool {
    !NSRunningApplication::runningApplicationsWithBundleIdentifier(&NSString::from_str(bundle))
        .is_empty()
}
/// The frontmost application and whether it fills a display.
fn front_application() -> Option<Application> {
    let app = NSWorkspace::sharedWorkspace().frontmostApplication()?;
    let app_id = app
        .bundleIdentifier()
        .map(|s| s.to_string())
        .unwrap_or_default();
    let resource_class = app
        .executableURL()
        .and_then(|url| url.lastPathComponent())
        .map(|s| s.to_string())
        .or_else(|| app.localizedName().map(|s| s.to_string()))
        .unwrap_or_default();
    if app_id.is_empty() && resource_class.is_empty() {
        return None;
    }
    let fullscreen = fills_a_display(app.processIdentifier());
    Some(Application {
        app_id,
        resource_class,
        fullscreen,
    })
}
/// A normal-layer window of `pid` exactly as large as a display is full screen
/// (a maximized window leaves the menu bar). Window geometry needs no permission.
fn fills_a_display(pid: i32) -> bool {
    let mut ids = [0u32; 16];
    let mut count = 0u32;
    if unsafe { ffi::CGGetActiveDisplayList(16, ids.as_mut_ptr(), &mut count) } != 0 {
        return false;
    }
    let displays: Vec<_> = ids[..count as usize]
        .iter()
        .map(|id| unsafe { ffi::CGDisplayBounds(*id) })
        .collect();
    let list = unsafe {
        ffi::CGWindowListCopyWindowInfo(
            ffi::kCGWindowListOptionOnScreenOnly | ffi::kCGWindowListExcludeDesktopElements,
            0,
        )
    };
    if list.is_null() {
        return false;
    }
    let mut found = false;
    for index in 0..unsafe { CFArrayGetCount(list) } {
        let window = unsafe { CFArrayGetValueAtIndex(list, index) }
            as core_foundation_sys::dictionary::CFDictionaryRef;
        if unsafe { cf::dict_i64(window, "kCGWindowOwnerPID") } != Some(i64::from(pid))
            || unsafe { cf::dict_i64(window, "kCGWindowLayer") } != Some(0)
        {
            continue;
        }
        let Some(bounds) = (unsafe { cf::dict_dict(window, "kCGWindowBounds") }) else {
            continue;
        };
        let raw = bounds;
        let (w, h) = (unsafe { cf::dict_i64(raw, "Width") }, unsafe {
            cf::dict_i64(raw, "Height")
        });
        if let (Some(w), Some(h)) = (w, h) {
            if displays
                .iter()
                .any(|d| d.size.width as i64 == w && d.size.height as i64 == h)
            {
                found = true;
                break;
            }
        }
    }
    unsafe { core_foundation_sys::base::CFRelease(list as _) };
    found
}
fn screen_locked() -> Option<bool> {
    let dict = unsafe { ffi::CGSessionCopyCurrentDictionary() };
    if dict.is_null() {
        return None;
    }
    let locked = unsafe { cf::dict_bool(dict, "CGSSessionScreenIsLocked") }.unwrap_or(false);
    unsafe { core_foundation_sys::base::CFRelease(dict as _) };
    Some(locked)
}
#[derive(Default)]
struct Players {
    spotify: Option<Media>,
    music: Option<Media>,
}
impl Players {
    fn list(&self) -> Vec<Media> {
        [&self.spotify, &self.music]
            .into_iter()
            .flatten()
            .cloned()
            .collect()
    }
}
fn media_from(
    note: &NSNotification,
    player: &str,
    identity: &str,
    bundle: &str,
    duration_ms: bool,
) -> Media {
    let state = user_info_string(note, "Player State");
    let status = match state.as_deref() {
        Some("Playing") => Some("Playing"),
        Some("Paused") => Some("Paused"),
        Some("Stopped") => Some("Stopped"),
        _ => None,
    };
    let length_us = user_info_number(
        note,
        if duration_ms {
            "Duration"
        } else {
            "Total Time"
        },
    )
    .filter(|ms| *ms > 0.0)
    .map(|ms| (ms * 1000.0) as u64);
    let position_us = user_info_number(note, "Playback Position")
        .filter(|s| *s >= 0.0)
        .map(|s| (s * 1_000_000.0) as u64);
    Media {
        player: player.into(),
        identity: Some(identity.into()),
        desktop_entry: Some(bundle.into()),
        playback_status: status.map(Into::into),
        title: user_info_string(note, "Name").map(|s| s.chars().take(200).collect()),
        artists: user_info_string(note, "Artist").map(|a| vec![a.chars().take(200).collect()]),
        album: user_info_string(note, "Album").map(|s| s.chars().take(200).collect()),
        content_type: None,
        position_us: position_us.zip(length_us).map(|(p, l)| p.min(l)),
        length_us: position_us.and(length_us),
        position_at_ms: position_us.map(|_| crate::mqtt::now_ms()),
    }
}
/// While active.
pub struct Workspace {
    tokens: Vec<(bool, Token)>,
}
impl Workspace {
    pub fn start(events: UnboundedSender<Event>) -> Self {
        let _ = MainThreadMarker::new().expect("collectors run on the main thread");
        let workspace = NSWorkspace::sharedWorkspace();
        let center = workspace.notificationCenter();
        let distributed = NSDistributedNotificationCenter::defaultCenter();
        let mut tokens: Vec<(bool, Token)> = Vec::new();
        let players = Rc::new(RefCell::new(Players::default()));

        let report_app = {
            let events = events.clone();
            move || {
                let _ = events.send(Event::Application(front_application()));
            }
        };
        let report_media = {
            let events = events.clone();
            let players = players.clone();
            move || {
                let _ = events.send(Event::Media(Some(players.borrow().list())));
            }
        };
        // Initial values: what is in front, lock, display, which players run.
        report_app();
        let _ = events.send(Event::Lock(screen_locked()));
        let _ = events.send(Event::DisplayAwake(Some(super::power::display_awake())));
        for (bundle, player, identity, slot) in [
            (SPOTIFY, "spotify", "Spotify", 0),
            (MUSIC, "music", "Music", 1),
        ] {
            if running(bundle) {
                let media = Media {
                    player: player.into(),
                    identity: Some(identity.into()),
                    desktop_entry: Some(bundle.into()),
                    ..Media::default()
                };
                if slot == 0 {
                    players.borrow_mut().spotify = Some(media);
                } else {
                    players.borrow_mut().music = Some(media);
                }
            }
        }
        report_media();

        let r = report_app.clone();
        tokens.push((
            false,
            observe(
                &center,
                "NSWorkspaceDidActivateApplicationNotification",
                move |_| r(),
            ),
        ));
        let r = report_app.clone();
        tokens.push((
            false,
            observe(
                &center,
                "NSWorkspaceActiveSpaceDidChangeNotification",
                move |_| r(),
            ),
        ));
        let e = events.clone();
        tokens.push((
            false,
            observe(
                &center,
                "NSWorkspaceScreensDidSleepNotification",
                move |_| {
                    let _ = e.send(Event::DisplayAwake(Some(false)));
                },
            ),
        ));
        let e = events.clone();
        tokens.push((
            false,
            observe(
                &center,
                "NSWorkspaceScreensDidWakeNotification",
                move |_| {
                    let _ = e.send(Event::DisplayAwake(Some(true)));
                },
            ),
        ));
        // Another user's session in front counts like a locked screen.
        let e = events.clone();
        tokens.push((
            false,
            observe(
                &center,
                "NSWorkspaceSessionDidResignActiveNotification",
                move |_| {
                    let _ = e.send(Event::Lock(Some(true)));
                },
            ),
        ));
        let e = events.clone();
        tokens.push((
            false,
            observe(
                &center,
                "NSWorkspaceSessionDidBecomeActiveNotification",
                move |_| {
                    let _ = e.send(Event::Lock(screen_locked()));
                },
            ),
        ));
        let e = events.clone();
        tokens.push((
            true,
            observe(&distributed, "com.apple.screenIsLocked", move |_| {
                let _ = e.send(Event::Lock(Some(true)));
            }),
        ));
        let e = events.clone();
        tokens.push((
            true,
            observe(&distributed, "com.apple.screenIsUnlocked", move |_| {
                let _ = e.send(Event::Lock(Some(false)));
            }),
        ));
        let (p, r) = (players.clone(), report_media.clone());
        tokens.push((
            true,
            observe(
                &distributed,
                "com.spotify.client.PlaybackStateChanged",
                move |note| {
                    p.borrow_mut().spotify =
                        Some(media_from(note, "spotify", "Spotify", SPOTIFY, true));
                    r();
                },
            ),
        ));
        let (p, r) = (players.clone(), report_media.clone());
        tokens.push((
            true,
            observe(&distributed, "com.apple.Music.playerInfo", move |note| {
                p.borrow_mut().music = Some(media_from(note, "music", "Music", MUSIC, false));
                r();
            }),
        ));
        // A player that quits is no longer a player.
        let (p, r) = (players.clone(), report_media.clone());
        tokens.push((
            false,
            observe(
                &center,
                "NSWorkspaceDidTerminateApplicationNotification",
                move |note| {
                    let bundle = note
                        .userInfo()
                        .and_then(|info| {
                            let key = NSString::from_str("NSWorkspaceApplicationKey");
                            let value: Option<Retained<AnyObject>> =
                                unsafe { msg_send![&*info, objectForKey: &**key] };
                            value
                        })
                        .and_then(|app| app.downcast::<NSRunningApplication>().ok())
                        .and_then(|app| app.bundleIdentifier().map(|s| s.to_string()));
                    match bundle.as_deref() {
                        Some(SPOTIFY) => p.borrow_mut().spotify = None,
                        Some(MUSIC) => p.borrow_mut().music = None,
                        _ => return,
                    }
                    r();
                },
            ),
        ));
        if std::env::var_os("LUGN_TRACE_ALL").is_some() {
            // Diagnostics only: every notification name either center posts.
            let queue = NSOperationQueue::mainQueue();
            for (center, dist) in [(&*center, false), (&**distributed, true)] {
                let block = RcBlock::new(move |note: NonNull<NSNotification>| {
                    eprintln!(
                        "note {} {}",
                        if dist { "dist" } else { "ws" },
                        unsafe { note.as_ref() }.name()
                    );
                });
                let token = unsafe {
                    center.addObserverForName_object_queue_usingBlock(
                        None,
                        None,
                        Some(&queue),
                        &block,
                    )
                };
                tokens.push((dist, token));
            }
        }
        Self { tokens }
    }
}
impl Drop for Workspace {
    fn drop(&mut self) {
        let workspace = NSWorkspace::sharedWorkspace();
        let center = workspace.notificationCenter();
        let distributed = NSDistributedNotificationCenter::defaultCenter();
        for (is_distributed, token) in self.tokens.drain(..) {
            unsafe {
                if is_distributed {
                    distributed.removeObserver(token.as_ref());
                } else {
                    center.removeObserver(token.as_ref());
                }
            }
        }
    }
}
/// Always on: tells the coordinator a person is at the machine.
pub struct Arrival {
    tokens: Vec<Token>,
}
impl Arrival {
    pub fn start(signals: UnboundedSender<Signal>) -> Self {
        let center = NSWorkspace::sharedWorkspace().notificationCenter();
        let mut tokens = Vec::new();
        for name in [
            "NSWorkspaceScreensDidWakeNotification",
            "NSWorkspaceSessionDidBecomeActiveNotification",
        ] {
            let signals = signals.clone();
            tokens.push(observe(&center, name, move |_| {
                let _ = signals.send(Signal::UserArrived);
            }));
        }
        Self { tokens }
    }
}
impl Drop for Arrival {
    fn drop(&mut self) {
        let center = NSWorkspace::sharedWorkspace().notificationCenter();
        for token in self.tokens.drain(..) {
            unsafe { center.removeObserver(token.as_ref()) };
        }
    }
}
#[allow(dead_code)]
fn _types(_: CFType, _: CFArray<CFString>) {}
