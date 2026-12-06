//! The first prototype's analysis and colour code, kept as it was: the stock
//! firmware path (`--target bar`) still uses its colour helpers, and the simulator
//! (`ambisim`) replays its whole WLED loop as the baseline the new pipeline is
//! measured against.

#![allow(clippy::excessive_precision)]

/// Number of pixel rows (spread over the strip) handed to the analysis.
pub const SAMPLE_ROWS: usize = 4;
/// Rows (from the first one with picture content) averaged into the colours.
const EDGE_ROWS: usize = 3;
/// A pixel counts as picture when its brightest channel exceeds this.
const LIT_THRESHOLD: u8 = 18;
/// Extra pixels grabbed on each side of the picture so growth is noticed.
pub const REGION_MARGIN: u32 = 64;
/// How often the whole width is read again to notice a picture that grew.
pub const FULL_SCAN_EVERY_S: f64 = 0.75;
/// The scene counts as dark below this level (0-255, see `level`).
pub const DARK_ENTER: f32 = 6.0;
/// ... and the light comes back above this (hysteresis).
pub const DARK_EXIT: f32 = 12.0;
/// The bar stays off at least this long once switched off.
pub const MIN_OFF_S: f64 = 1.0;
/// An unchanged command is still repeated this often, in case a datagram was lost.
pub const RESEND_AFTER_S: f64 = 0.4;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Rgb {
    pub r: f32,
    pub g: f32,
    pub b: f32,
}

impl Rgb {
    pub fn max(self) -> f32 {
        self.r.max(self.g).max(self.b)
    }
    pub fn distance(self, other: Rgb) -> f32 {
        (self.r - other.r).abs() + (self.g - other.g).abs() + (self.b - other.b).abs()
    }
    pub fn mix(self, other: Rgb, alpha: f32) -> Rgb {
        Rgb {
            r: self.r + (other.r - self.r) * alpha,
            g: self.g + (other.g - self.g) * alpha,
            b: self.b + (other.b - self.b) * alpha,
        }
    }
    pub fn mean(colours: &[Rgb]) -> Rgb {
        let n = colours.len().max(1) as f32;
        Rgb {
            r: colours.iter().map(|c| c.r).sum::<f32>() / n,
            g: colours.iter().map(|c| c.g).sum::<f32>() / n,
            b: colours.iter().map(|c| c.b).sum::<f32>() / n,
        }
    }
}

/// What the top edge of the picture looks like right now.
#[derive(Debug, PartialEq)]
pub struct Edge {
    /// Index into the sampled rows of the first row with picture content.
    pub first_row: usize,
    /// Horizontal extent of the picture in pixels (`left..right`), relative to
    /// the captured region.
    pub span: (usize, usize),
    pub zones: Vec<Rgb>,
}

/// `rows` are BGRX pixel rows of equal width, top to bottom; the picture is split
/// into `zones` equal slices.
pub fn analyse(rows: &[Vec<u8>], zones: usize) -> Option<Edge> {
    let width = rows.iter().map(|r| r.len() / 4).min()?;
    let min_lit = (width / 50).max(8);
    let extent = |row: &Vec<u8>| -> Option<(usize, usize)> {
        let mut first = None;
        let mut last = 0;
        let mut count = 0;
        for x in 0..width {
            let p = &row[x * 4..x * 4 + 3];
            if p[0].max(p[1]).max(p[2]) > LIT_THRESHOLD {
                first.get_or_insert(x);
                last = x;
                count += 1;
            }
        }
        (count >= min_lit).then(|| (first.unwrap_or(0), last))
    };
    let extents: Vec<Option<(usize, usize)>> = rows.iter().map(extent).collect();
    let first_row = extents.iter().position(Option::is_some)?;
    let end = (first_row + EDGE_ROWS).min(rows.len());
    let used = &extents[first_row..end];
    let left = used.iter().flatten().map(|e| e.0).min()?;
    let right = used.iter().flatten().map(|e| e.1).max()?;
    if right < left + zones {
        return None;
    }
    let span_width = right + 1 - left;
    let mut colours = vec![Rgb::default(); zones];
    for (z, zone) in colours.iter_mut().enumerate() {
        let x0 = left + z * span_width / zones;
        let x1 = left + (z + 1) * span_width / zones;
        let (mut r, mut g, mut b, mut n) = (0f64, 0f64, 0f64, 0f64);
        for row in &rows[first_row..end] {
            for x in (x0..x1).step_by(2) {
                b += f64::from(row[x * 4]);
                g += f64::from(row[x * 4 + 1]);
                r += f64::from(row[x * 4 + 2]);
                n += 1.0;
            }
        }
        if n > 0.0 {
            *zone = Rgb {
                r: (r / n) as f32,
                g: (g / n) as f32,
                b: (b / n) as f32,
            };
        }
    }
    Some(Edge {
        first_row,
        span: (left, right + 1),
        zones: colours,
    })
}

pub fn to_hsv(c: Rgb) -> (f32, f32, f32) {
    let max = c.max();
    let min = c.r.min(c.g).min(c.b);
    let d = max - min;
    let h = if d == 0.0 {
        0.0
    } else if max == c.r {
        ((c.g - c.b) / d).rem_euclid(6.0)
    } else if max == c.g {
        (c.b - c.r) / d + 2.0
    } else {
        (c.r - c.g) / d + 4.0
    };
    (h / 6.0, if max == 0.0 { 0.0 } else { d / max }, max / 255.0)
}

pub fn from_hsv(h: f32, s: f32, v: f32) -> u32 {
    let i = (h * 6.0).floor();
    let f = h * 6.0 - i;
    let (p, q, t) = (v * (1.0 - s), v * (1.0 - f * s), v * (1.0 - (1.0 - f) * s));
    let (r, g, b) = match (i as i32).rem_euclid(6) {
        0 => (v, t, p),
        1 => (q, v, p),
        2 => (p, v, t),
        3 => (p, q, v),
        4 => (t, p, v),
        _ => (v, p, q),
    };
    let byte = |x: f32| (x * 255.0).round().clamp(0.0, 255.0) as u32;
    byte(r) << 16 | byte(g) << 8 | byte(b)
}

/// Perceived level 0..1 of a colour: mostly its brightest channel (saturated
/// colours should glow), tempered by luma so pure blue does not read as full white.
pub fn level(c: Rgb) -> f32 {
    let luma = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
    (0.75 * c.max() + 0.25 * luma) / 255.0
}

/// Colour at full value (the bar ignores value in segment mode anyway) with
/// boosted saturation, plus the brightness the scene calls for (1..=max).
/// Hue is noise near black, so saturation fades out there.
pub fn lamp_colour(c: Rgb, sat_boost: f32, max_bright: u8) -> (u32, u8) {
    let (h, s, _) = to_hsv(c);
    let v = level(c);
    let fade = ((v - 0.03) / 0.09).clamp(0.0, 1.0);
    let bright = (v.powf(0.85) * f32::from(max_bright))
        .round()
        .clamp(1.0, f32::from(max_bright));
    (
        from_hsv(h, (s * sat_boost).min(1.0) * fade, 1.0),
        bright as u8,
    )
}

/// One LED's bytes for the realtime stream: saturation boosted, hue faded out near
/// black (it is noise there), scaled by the brightness cap. The firmware applies gamma.
pub fn led_colour(c: Rgb, sat_boost: f32, max_bright: u8) -> [u8; 3] {
    let (h, s, v) = to_hsv(c);
    let fade = ((v - 0.02) / 0.06).clamp(0.0, 1.0);
    let rgb = from_hsv(h, (s * sat_boost).min(1.0) * fade, v);
    let cap = f32::from(max_bright) / 100.0;
    [16, 8, 0].map(|shift| (f32::from(((rgb >> shift) & 0xFF) as u8) * cap).round() as u8)
}

/// Pulls three zone colours towards their mean. The wall behind a monitor
/// blends the zones, so strongly different neighbours just turn white there.
pub fn spread_zones(zones: &[Rgb], spread: f32) -> Vec<Rgb> {
    let mean = Rgb::mean(zones);
    zones.iter().map(|z| mean.mix(*z, spread)).collect()
}

/// The prototype's WLED loop (`--target wled`), step by step with simulated time,
/// so the simulator can replay it exactly. Returns the packet it would send.
pub struct LegacyLoop {
    pub leds: usize,
    pub sat: f32,
    pub max_bright: u8,
    pub attack_s: f32,
    pub release_s: f32,
    pub off_after_s: f64,
    pub flip: bool,
    pub screen_width: u32,
    smoothed: Vec<Rgb>,
    last_tick: Option<f64>,
    cut_votes: u8,
    light_votes: u8,
    off_at: f64,
    dark_since: Option<f64>,
    pub powered_off: bool,
    pub region: (u32, u32),
    last_full: f64,
    last_sent: Option<(Vec<u8>, f64)>,
}

impl LegacyLoop {
    /// The prototype's defaults as the web UI started it (zones, 60 Hz).
    pub fn new(leds: usize, screen_width: u32) -> LegacyLoop {
        LegacyLoop {
            leds,
            sat: 1.25,
            max_bright: 100,
            attack_s: 0.06,
            release_s: 0.22,
            off_after_s: 1.5,
            flip: false,
            screen_width,
            smoothed: vec![Rgb::default(); leds],
            last_tick: None,
            cut_votes: 0,
            light_votes: 0,
            off_at: 0.0,
            dark_since: None,
            powered_off: false,
            region: (0, screen_width),
            last_full: 0.0,
            last_sent: None,
        }
    }

    /// One loop iteration at time `now` with `rows` sampled from the current
    /// `region` (see `Screen::rows`: `SAMPLE_ROWS` rows spread over the strip).
    pub fn step(&mut self, now: f64, rows: &[Vec<u8>]) -> Option<Vec<u8>> {
        let full = (0u32, self.screen_width);
        let was_full = self.region == full;
        let edge = analyse(rows, self.leds);
        if was_full {
            self.last_full = now;
        }
        self.region = match &edge {
            Some(e) if now - self.last_full < FULL_SCAN_EVERY_S => {
                let (rx, rw) = self.region;
                let cut_left = rx > 0 && e.span.0 < 8;
                let cut_right = rx + rw < self.screen_width && e.span.1 + 8 > rw as usize;
                if cut_left || cut_right {
                    full
                } else {
                    let left = (rx + e.span.0 as u32).saturating_sub(REGION_MARGIN);
                    let right = (rx + e.span.1 as u32 + REGION_MARGIN).min(self.screen_width);
                    (left, right - left)
                }
            }
            _ => full,
        };
        let target = edge
            .as_ref()
            .map_or_else(|| vec![Rgb::default(); self.leds], |e| e.zones.clone());
        let dt = self.last_tick.map_or(0.0, |l| (now - l) as f32);
        self.last_tick = Some(now);
        let far = self
            .smoothed
            .iter()
            .zip(&target)
            .map(|(a, b)| a.distance(*b))
            .fold(0.0, f32::max)
            > 160.0;
        self.cut_votes = if far {
            self.cut_votes.saturating_add(1)
        } else {
            0
        };
        for (s, t) in self.smoothed.iter_mut().zip(&target) {
            let tau = if level(*t) > level(*s) {
                self.attack_s
            } else {
                self.release_s
            };
            let alpha = if self.cut_votes >= 2 || tau == 0.0 {
                1.0
            } else {
                1.0 - (-dt / tau).exp()
            };
            *s = s.mix(*t, alpha);
        }
        let brightness = level(Rgb::mean(&self.smoothed)) * 255.0;
        let dark = edge.is_none()
            || brightness
                < if self.powered_off {
                    DARK_EXIT
                } else {
                    DARK_ENTER
                };
        if dark {
            self.light_votes = 0;
            let since = *self.dark_since.get_or_insert(now);
            if !self.powered_off && now - since >= self.off_after_s {
                self.powered_off = true;
                self.off_at = now;
            }
        } else {
            self.dark_since = None;
            if self.powered_off {
                self.light_votes += 1;
                if self.light_votes >= 2 && now - self.off_at >= MIN_OFF_S {
                    self.powered_off = false;
                }
            }
        }
        if self.powered_off {
            return None;
        }
        let mut frame = vec![2u8, 2];
        let mut leds: Vec<[u8; 3]> = self
            .smoothed
            .iter()
            .map(|c| led_colour(*c, self.sat, self.max_bright))
            .collect();
        if self.flip {
            leds.reverse();
        }
        frame.extend(leds.into_iter().flatten());
        let due = self
            .last_sent
            .as_ref()
            .is_none_or(|(k, at)| *k != frame || now - at > RESEND_AFTER_S);
        if due {
            self.last_sent = Some((frame.clone(), now));
            Some(frame)
        } else {
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    /// A row of BGRX pixels from a colour function of x.
    fn row(width: usize, colour: impl Fn(usize) -> [u8; 3]) -> Vec<u8> {
        (0..width)
            .flat_map(|x| {
                let [r, g, b] = colour(x);
                [b, g, r, 0]
            })
            .collect()
    }

    #[test]
    fn full_width_picture_gives_three_zone_colours() {
        let colour = |x: usize| {
            if x < 100 {
                [200, 0, 0]
            } else if x < 200 {
                [0, 200, 0]
            } else {
                [0, 0, 200]
            }
        };
        let rows: Vec<_> = (0..4).map(|_| row(300, colour)).collect();
        let edge = analyse(&rows, 3).expect("picture");
        assert_eq!(edge.first_row, 0);
        assert_eq!(edge.span, (0, 300));
        assert_eq!(
            edge.zones[0],
            Rgb {
                r: 200.0,
                g: 0.0,
                b: 0.0
            }
        );
        assert_eq!(
            edge.zones[1],
            Rgb {
                r: 0.0,
                g: 200.0,
                b: 0.0
            }
        );
        assert_eq!(
            edge.zones[2],
            Rgb {
                r: 0.0,
                g: 0.0,
                b: 200.0
            }
        );
    }

    #[test]
    fn pillarbox_and_letterbox_bars_are_skipped() {
        // 600 px wide screen, picture in x 150..450 and from the third sampled row.
        let black = row(600, |_| [0, 0, 0]);
        let picture = row(600, |x| {
            if (150..450).contains(&x) {
                [90, 120, 150]
            } else {
                [0, 0, 0]
            }
        });
        let rows = vec![
            black.clone(),
            black,
            picture.clone(),
            picture.clone(),
            picture.clone(),
            picture,
        ];
        let edge = analyse(&rows, 3).expect("picture");
        assert_eq!(edge.first_row, 2);
        assert_eq!(edge.span, (150, 450));
        for zone in edge.zones {
            assert_eq!(
                zone,
                Rgb {
                    r: 90.0,
                    g: 120.0,
                    b: 150.0
                }
            );
        }
    }

    #[test]
    fn dark_screen_has_no_picture() {
        let rows: Vec<_> = (0..4).map(|_| row(200, |_| [5, 5, 5])).collect();
        assert_eq!(analyse(&rows, 3), None);
    }

    #[test]
    fn hsv_round_trip_keeps_hue_and_full_value() {
        let (h, s, v) = to_hsv(Rgb {
            r: 40.0,
            g: 20.0,
            b: 10.0,
        });
        assert!((v - 40.0 / 255.0).abs() < 1e-6);
        assert!((s - 0.75).abs() < 1e-6);
        // 40:20:10 scaled to full value is 255:127.5:63.75.
        assert_eq!(from_hsv(h, s, 1.0), 0xFF_80_40);
    }

    #[test]
    fn lamp_colour_follows_the_scene_level() {
        // Level of pure red = 0.75 + 0.25 * 0.2126 = 0.803; ^0.85 = 0.83.
        assert_eq!(
            lamp_colour(
                Rgb {
                    r: 255.0,
                    g: 0.0,
                    b: 0.0
                },
                1.0,
                100
            ),
            (0xFF0000, 83)
        );
        assert_eq!(
            lamp_colour(
                Rgb {
                    r: 255.0,
                    g: 255.0,
                    b: 255.0
                },
                1.25,
                60
            ),
            (0xFFFFFF, 60)
        );
        // Near black: no hue (it would be noise), 1 % brightness.
        assert_eq!(
            lamp_colour(
                Rgb {
                    r: 1.0,
                    g: 0.0,
                    b: 0.0
                },
                1.0,
                100
            ),
            (0xFFFFFF, 1)
        );
        // Pure blue is not perceived as bright as white.
        assert!(
            lamp_colour(
                Rgb {
                    r: 0.0,
                    g: 0.0,
                    b: 255.0
                },
                1.0,
                100
            )
            .1 < lamp_colour(
                Rgb {
                    r: 255.0,
                    g: 255.0,
                    b: 255.0
                },
                1.0,
                100
            )
            .1 + 1
        );
    }

    #[test]
    fn spread_pulls_zones_towards_their_mean() {
        let zones = [
            Rgb {
                r: 255.0,
                g: 0.0,
                b: 0.0,
            },
            Rgb {
                r: 0.0,
                g: 255.0,
                b: 0.0,
            },
            Rgb {
                r: 0.0,
                g: 0.0,
                b: 255.0,
            },
        ];
        assert_eq!(spread_zones(&zones, 1.0), zones);
        let flat = spread_zones(&zones, 0.0);
        assert!(
            flat.iter()
                .all(|z| (z.r - 85.0).abs() < 1e-3 && (z.g - 85.0).abs() < 1e-3)
        );
        let half = spread_zones(&zones, 0.5);
        assert!((half[0].r - 170.0).abs() < 1e-3 && (half[0].g - 42.5).abs() < 1e-3);
    }

    #[test]
    fn forty_slices_follow_the_picture_left_to_right() {
        // 400 px wide picture, red on the left half and blue on the right.
        let rows: Vec<_> = (0..4)
            .map(|_| row(400, |x| if x < 200 { [200, 0, 0] } else { [0, 0, 200] }))
            .collect();
        let edge = analyse(&rows, 40).expect("picture");
        assert_eq!(edge.zones.len(), 40);
        assert!(edge.zones[..20].iter().all(|c| c.r == 200.0 && c.b == 0.0));
        assert!(edge.zones[20..].iter().all(|c| c.b == 200.0 && c.r == 0.0));
    }

    #[test]
    fn led_colour_keeps_level_and_caps_brightness() {
        assert_eq!(
            led_colour(
                Rgb {
                    r: 200.0,
                    g: 0.0,
                    b: 0.0
                },
                1.0,
                100
            ),
            [200, 0, 0]
        );
        assert_eq!(
            led_colour(
                Rgb {
                    r: 200.0,
                    g: 0.0,
                    b: 0.0
                },
                1.0,
                50
            ),
            [100, 0, 0]
        );
        // Dim grey keeps its level but gets no invented hue.
        let grey = led_colour(
            Rgb {
                r: 12.0,
                g: 10.0,
                b: 10.0,
            },
            1.5,
            100,
        );
        assert!(grey[0] >= 11 && grey[0] <= 12 && grey[1].abs_diff(grey[2]) <= 1);
    }
}
