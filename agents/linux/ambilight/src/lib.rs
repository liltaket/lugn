//! Screen-edge ambilight for the Yeelight Monitor Light Bar Pro (`lamp15`):
//! the capture-independent pipeline, so the binary, the simulator (`ambisim`) and
//! the tests share one implementation.
//!
//! line probe -> [`probe`] (picture box: pillar/letterbox, video window)
//! -> band under the box's top edge -> [`analyse`] (weighted bins, linear light)
//!    and slices further down -> [`deep`] (more weight where the top is dark)
//! -> [`geometry`] (LED positions in mm, one sample window per LED)
//! -> [`temporal`] (Oklab, adaptive, cut-aware, dark handling)
//! -> [`render`] (grade, [`wall`] solver on physical positions, calibration,
//!    packet) and [`preview`] (what the ambilight sees, on request)

pub mod analyse;
pub mod audio;
pub mod beat;
pub mod color;
pub mod config;
pub mod deep;
pub mod geometry;
pub mod legacy;
pub mod patterns;
pub mod preview;
pub mod probe;
pub mod render;
pub mod sim;
pub mod temporal;
pub mod under;
pub mod wall;
