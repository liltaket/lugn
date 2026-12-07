//! Calibration reference patches. The same names and colours are drawn on the
//! screen's top edge by `web/calib_patch.py`; `--source pattern:NAME` feeds them
//! straight into the pipeline (no capture), for tests and for a dry run.

/// Names, in the order the UI lists them.
pub const NAMES: [&str; 20] = [
    "white",
    "grey75",
    "grey50",
    "grey25",
    "greys",
    "red",
    "green",
    "blue",
    "cyan",
    "magenta",
    "yellow",
    "primaries",
    "skin",
    "split",
    "marker",
    "sweep",
    "ramp",
    "black",
    "rgb_thirds",
    "warm",
];

/// sRGB colour of pattern `name` at horizontal position `u` (0..1 across the
/// screen) and time `t` seconds. `None` for an unknown name.
pub fn colour(name: &str, u: f32, t: f32) -> Option<[u8; 3]> {
    let block = |cols: &[[u8; 3]]| cols[((u * cols.len() as f32) as usize).min(cols.len() - 1)];
    Some(match name {
        "white" => [255, 255, 255],
        "grey75" => [191, 191, 191],
        "grey50" => [128, 128, 128],
        "grey25" => [64, 64, 64],
        "greys" => block(&[[32; 3], [64; 3], [128; 3], [191; 3], [255; 3]]),
        "red" => [255, 0, 0],
        "green" => [0, 255, 0],
        "blue" => [0, 0, 255],
        "cyan" => [0, 255, 255],
        "magenta" => [255, 0, 255],
        "yellow" => [255, 255, 0],
        "primaries" => block(&[
            [255, 0, 0],
            [255, 255, 0],
            [0, 255, 0],
            [0, 255, 255],
            [0, 0, 255],
            [255, 0, 255],
        ]),
        "rgb_thirds" => block(&[[255, 0, 0], [0, 255, 0], [0, 0, 255]]),
        "skin" => [224, 172, 105],
        "warm" => [255, 147, 41],
        // Two saturated colours side by side: does the wall turn white between them?
        "split" => block(&[[255, 0, 0], [0, 0, 255]]),
        // White stripe at 25 %, red stripe at 75 %: which end is which, and offset.
        // The dim background keeps the picture area at full width (a black one
        // would look like pillar bars).
        "marker" => {
            if (u - 0.25).abs() < 0.01 {
                [255, 255, 255]
            } else if (u - 0.75).abs() < 0.01 {
                [255, 0, 0]
            } else {
                [40, 40, 40]
            }
        }
        // A white stripe crossing the screen in 8 s.
        "sweep" => {
            let pos = (t / 8.0).fract();
            if (u - pos).abs() < 0.015 {
                [255, 255, 255]
            } else {
                [40, 40, 40]
            }
        }
        "ramp" => {
            let v = (u * 255.0).round() as u8;
            [v, v, v]
        }
        "black" => [0, 0, 0],
        _ => return None,
    })
}

/// Fills a BGRX strip of `w` x `h` with pattern `name` at time `t`.
pub fn render(name: &str, w: usize, h: usize, t: f32, buf: &mut Vec<u8>) -> bool {
    if colour(name, 0.0, t).is_none() {
        return false;
    }
    buf.clear();
    buf.resize(w * h * 4, 255);
    for x in 0..w {
        let [r, g, b] = colour(name, (x as f32 + 0.5) / w as f32, t).unwrap_or([0; 3]);
        for y in 0..h {
            let o = (y * w + x) * 4;
            buf[o] = b;
            buf[o + 1] = g;
            buf[o + 2] = r;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_listed_pattern_exists() {
        for n in NAMES {
            assert!(colour(n, 0.5, 1.0).is_some(), "{n}");
        }
        assert!(colour("nope", 0.5, 0.0).is_none());
        assert_eq!(colour("marker", 0.25, 0.0), Some([255, 255, 255]));
        assert_eq!(colour("split", 0.9, 0.0), Some([0, 0, 255]));
    }
}
