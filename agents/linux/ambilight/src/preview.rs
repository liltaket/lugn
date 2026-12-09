//! "What the ambilight sees": a small picture of the screen as the probe saw it,
//! the detected picture box, the sampled band, the deep range and the slices of
//! the last deep round, each LED's sample window and the
//! colours sent, at the LEDs' physical positions (with the gap). Written only on
//! request (`--preview DIR`, while `DIR/want` is fresh), to local files, as a PNG
//! encoded here (stored deflate, std only).

use crate::color::{C3, linear_to_srgb};
use crate::probe::PicBox;
use std::io::Write;
use std::path::Path;

pub const WIDTH: usize = 640;

pub struct Snapshot<'a> {
    /// Probe grid colours (sRGB), `gw` x `gh`, or empty.
    pub grid: &'a [[u8; 3]],
    pub gw: usize,
    pub gh: usize,
    pub screen: (u32, u32),
    pub screen_mm: [f32; 2],
    pub pic: PicBox,
    pub band: (u32, u32, u32, u32),
    /// The deep range under the band (dashed) and the slices of the last deep
    /// round (solid), if any.
    pub deep: Option<(u32, u32, u32, u32)>,
    pub slices: &'a [(u32, u32, u32, u32)],
    /// LED centres and sample windows, mm from the screen centre, left to right.
    pub leds_mm: &'a [f32],
    pub pitch_mm: f32,
    pub windows_mm: &'a [(f32, f32)],
    /// Linear LED levels (left to right).
    pub colours: &'a [C3],
}

/// RGB image: the screen (aspect kept), a row of window spans, the LED strip.
pub fn render(s: &Snapshot) -> (usize, usize, Vec<u8>) {
    let (sw, sh) = (s.screen.0.max(1) as f32, s.screen.1.max(1) as f32);
    let w = WIDTH;
    let screen_h = ((w as f32 * sh / sw).round() as usize).clamp(40, 400);
    let (gap1, spans, gap2, strip) = (4, 6, 4, 22);
    let h = screen_h + gap1 + spans + gap2 + strip;
    let mut img = vec![24u8; w * h * 3];
    let put = |img: &mut Vec<u8>, x: usize, y: usize, c: [u8; 3]| {
        if x < w && y < h {
            let o = (y * w + x) * 3;
            img[o..o + 3].copy_from_slice(&c);
        }
    };
    // Screen from the probe grid.
    for y in 0..screen_h {
        for x in 0..w {
            let c = if s.gw > 0 && s.gh > 0 && s.grid.len() == s.gw * s.gh {
                s.grid[(y * s.gh / screen_h) * s.gw + x * s.gw / w]
            } else {
                [40, 40, 40]
            };
            put(&mut img, x, y, c);
        }
    }
    let sx = |px: f32| (px / sw * w as f32).round() as isize;
    let sy = |py: f32| (py / sh * screen_h as f32).round() as isize;
    let rect =
        |img: &mut Vec<u8>, x0: isize, y0: isize, x1: isize, y1: isize, c: [u8; 3], dash: bool| {
            let (x1, y1) = (x1.max(x0 + 1) - 1, y1.max(y0 + 1) - 1);
            for x in x0..=x1 {
                if !dash || (x / 4) % 2 == 0 {
                    for y in [y0, y1] {
                        if x >= 0 && y >= 0 {
                            put(img, x as usize, y as usize, c);
                        }
                    }
                }
            }
            for y in y0..=y1 {
                if !dash || (y / 4) % 2 == 0 {
                    for x in [x0, x1] {
                        if x >= 0 && y >= 0 {
                            put(img, x as usize, y as usize, c);
                        }
                    }
                }
            }
        };
    if let Some(d) = s.deep {
        rect(
            &mut img,
            sx(d.0 as f32),
            sy(d.1 as f32),
            sx((d.0 + d.2) as f32),
            sy((d.1 + d.3) as f32),
            [255, 90, 200],
            true,
        );
    }
    for d in s.slices {
        rect(
            &mut img,
            sx(d.0 as f32),
            sy(d.1 as f32),
            sx((d.0 + d.2) as f32),
            sy((d.1 + d.3) as f32).max(sy(d.1 as f32) + 2),
            [255, 90, 200],
            false,
        );
    }
    let b = s.band;
    rect(
        &mut img,
        sx(b.0 as f32),
        sy(b.1 as f32),
        sx((b.0 + b.2) as f32),
        sy((b.1 + b.3) as f32),
        [0, 220, 255],
        true,
    );
    let p = s.pic;
    rect(
        &mut img,
        sx(p.x0 as f32),
        sy(p.y0 as f32),
        sx(p.x1 as f32),
        sy(p.y1 as f32),
        [255, 210, 0],
        false,
    );
    // mm -> image x.
    let ppm = sw / s.screen_mm[0].max(1.0);
    let mx = |mm: f32| sx(sw / 2.0 + mm * ppm);
    let y_spans = screen_h + gap1;
    for (k, &(a, bb)) in s.windows_mm.iter().enumerate() {
        let shade = if k % 2 == 0 {
            [170, 170, 170]
        } else {
            [110, 110, 110]
        };
        let row = y_spans + (k % 2) * (spans / 2);
        for x in mx(a)..mx(bb).max(mx(a) + 1) {
            for y in row..row + spans / 2 {
                if x >= 0 {
                    put(&mut img, x as usize, y, shade);
                }
            }
        }
    }
    let y_strip = y_spans + spans + gap2;
    let half = (s.pitch_mm * ppm / sw * w as f32 * 0.42).max(1.0);
    for (k, &c_mm) in s.leds_mm.iter().enumerate() {
        let c = s.colours.get(k).copied().unwrap_or([0.0; 3]);
        let srgb = c.map(|v| (linear_to_srgb(v.clamp(0.0, 1.0)) * 255.0).round() as u8);
        let cx = mx(c_mm) as f32;
        for x in (cx - half).round() as isize..=(cx + half).round() as isize {
            for y in y_strip..y_strip + strip {
                if x >= 0 {
                    put(&mut img, x as usize, y, srgb);
                }
            }
        }
    }
    (w, h, img)
}

fn crc32(data: &[&[u8]]) -> u32 {
    let mut table = [0u32; 256];
    for (i, t) in table.iter_mut().enumerate() {
        let mut c = i as u32;
        for _ in 0..8 {
            c = if c & 1 != 0 {
                0xEDB8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
        }
        *t = c;
    }
    let mut c = 0xFFFF_FFFFu32;
    for part in data {
        for &b in *part {
            c = table[((c ^ u32::from(b)) & 0xFF) as usize] ^ (c >> 8);
        }
    }
    c ^ 0xFFFF_FFFF
}

/// An 8-bit RGB PNG (no compression).
pub fn png(w: usize, h: usize, rgb: &[u8]) -> Vec<u8> {
    let mut raw = Vec::with_capacity(h * (w * 3 + 1));
    for y in 0..h {
        raw.push(0);
        raw.extend_from_slice(&rgb[y * w * 3..(y + 1) * w * 3]);
    }
    let mut z = vec![0x78, 0x01];
    let chunks: Vec<&[u8]> = raw.chunks(65535).collect();
    for (i, c) in chunks.iter().enumerate() {
        z.push(u8::from(i + 1 == chunks.len()));
        let len = c.len() as u16;
        z.extend_from_slice(&len.to_le_bytes());
        z.extend_from_slice(&(!len).to_le_bytes());
        z.extend_from_slice(c);
    }
    let (mut a, mut b) = (1u32, 0u32);
    for &x in &raw {
        a = (a + u32::from(x)) % 65521;
        b = (b + a) % 65521;
    }
    z.extend_from_slice(&((b << 16) | a).to_be_bytes());
    let mut out = b"\x89PNG\r\n\x1a\n".to_vec();
    let mut chunk = |kind: &[u8; 4], data: &[u8]| {
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        out.extend_from_slice(kind);
        out.extend_from_slice(data);
        out.extend_from_slice(&crc32(&[kind, data]).to_be_bytes());
    };
    let mut ihdr = Vec::new();
    ihdr.extend_from_slice(&(w as u32).to_be_bytes());
    ihdr.extend_from_slice(&(h as u32).to_be_bytes());
    ihdr.extend_from_slice(&[8, 2, 0, 0, 0]);
    chunk(b"IHDR", &ihdr);
    chunk(b"IDAT", &z);
    chunk(b"IEND", &[]);
    out
}

/// Writes `data` to `path` through a temporary file (mode 0600) and a rename.
pub fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let tmp = path.with_extension("tmp");
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&tmp)?;
    f.write_all(data)?;
    drop(f);
    std::fs::rename(&tmp, path)
}

/// Creates the preview directory (mode 0700).
pub fn ensure_dir(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    if !dir.is_dir() {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
    }
    Ok(())
}

/// The default preview directory: `$XDG_RUNTIME_DIR/lugn-ambilight`.
pub fn default_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("XDG_RUNTIME_DIR").map(|d| std::path::PathBuf::from(d).join("lugn-ambilight"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn png_is_well_formed() {
        let rgb: Vec<u8> = (0..30 * 20 * 3).map(|i| (i % 251) as u8).collect();
        let p = png(30, 20, &rgb);
        assert_eq!(&p[..8], b"\x89PNG\r\n\x1a\n");
        assert_eq!(&p[12..16], b"IHDR");
        // Known CRC of "IEND" with no data.
        assert_eq!(&p[p.len() - 4..], &0xAE42_6082u32.to_be_bytes());
        // Stored deflate: the pixel bytes are in the file as they are.
        let body = &p[8..];
        assert!(body.windows(10).any(|w| w == &rgb[..10]));
    }

    #[test]
    fn snapshot_draws_the_leds_at_their_positions() {
        let layout = crate::geometry::Layout::new(40, 496.0, 80.0, 0.0);
        let colours: Vec<C3> = (0..40)
            .map(|i| {
                if i < 20 {
                    [1.0, 0.0, 0.0]
                } else {
                    [0.0, 0.0, 1.0]
                }
            })
            .collect();
        let s = Snapshot {
            grid: &[],
            gw: 0,
            gh: 0,
            screen: (5120, 1440),
            screen_mm: [1193.0, 336.0],
            pic: PicBox::full(5120, 1440),
            band: (0, 0, 5120, 300),
            deep: None,
            slices: &[],
            leds_mm: &layout.x_mm,
            pitch_mm: layout.pitch,
            windows_mm: &[],
            colours: &colours,
        };
        let (w, h, img) = render(&s);
        let px = |x: usize| {
            let o = ((h - 5) * w + x) * 3;
            [img[o], img[o + 1], img[o + 2]]
        };
        // LED 0 sits at -248 mm: x = 320 - 248/1193*640 = 187; the gap is dark.
        assert_eq!(px(187), [255, 0, 0]);
        assert_eq!(px(320), [24, 24, 24]);
        assert_eq!(px(453), [0, 0, 255]);
    }
}
