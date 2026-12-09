//! Colour math. The pipeline works on linear-light RGB (`C3`, 0..1) and does its
//! perceptual decisions (smoothing thresholds, saturation, contrast) in Oklab.

use std::sync::OnceLock;

/// Linear RGB or Oklab triple.
pub type C3 = [f32; 3];

pub fn srgb_to_linear(x: f32) -> f32 {
    if x <= 0.04045 {
        x / 12.92
    } else {
        ((x + 0.055) / 1.055).powf(2.4)
    }
}

pub fn linear_to_srgb(y: f32) -> f32 {
    let y = y.max(0.0);
    if y <= 0.003_130_8 {
        y * 12.92
    } else {
        1.055 * y.powf(1.0 / 2.4) - 0.055
    }
}

/// sRGB byte to linear light.
pub fn srgb_lut() -> &'static [f32; 256] {
    static LUT: OnceLock<[f32; 256]> = OnceLock::new();
    LUT.get_or_init(|| std::array::from_fn(|i| srgb_to_linear(i as f32 / 255.0)))
}

pub fn lin_to_oklab(c: C3) -> C3 {
    let [r, g, b] = c;
    let l = 0.412_221_46 * r + 0.536_332_55 * g + 0.051_445_995 * b;
    let m = 0.211_903_5 * r + 0.680_699_5 * g + 0.107_396_96 * b;
    let s = 0.088_302_46 * r + 0.281_718_85 * g + 0.629_978_7 * b;
    let (l, m, s) = (l.max(0.0).cbrt(), m.max(0.0).cbrt(), s.max(0.0).cbrt());
    [
        0.210_454_26 * l + 0.793_617_8 * m - 0.004_072_047 * s,
        1.977_998_5 * l - 2.428_592_2 * m + 0.450_593_7 * s,
        0.025_904_037 * l + 0.782_771_77 * m - 0.808_675_77 * s,
    ]
}

pub fn oklab_to_lin(c: C3) -> C3 {
    let [ll, a, b] = c;
    let l = ll + 0.396_337_78 * a + 0.215_803_76 * b;
    let m = ll - 0.105_561_346 * a - 0.063_854_17 * b;
    let s = ll - 0.089_484_18 * a - 1.291_485_5 * b;
    let (l, m, s) = (l * l * l, m * m * m, s * s * s);
    [
        4.076_741_7 * l - 3.307_711_6 * m + 0.230_969_94 * s,
        -1.268_438 * l + 2.609_757_4 * m - 0.341_319_38 * s,
        -0.004_196_086_3 * l - 0.703_418_6 * m + 1.707_614_7 * s,
    ]
}

/// Like `oklab_to_lin`, but a colour outside the displayable range (a negative
/// channel) loses chroma at its own lightness and hue until it fits, instead of
/// having that channel cut off (which turns its hue).
pub fn oklab_to_lin_gamut(c: C3) -> C3 {
    let lin = oklab_to_lin(c);
    if lin.iter().all(|v| *v >= 0.0) || c[0] <= 0.0 {
        return lin;
    }
    let (mut lo, mut hi) = (0f32, 1f32);
    for _ in 0..12 {
        let k = 0.5 * (lo + hi);
        if oklab_to_lin([c[0], c[1] * k, c[2] * k])
            .iter()
            .all(|v| *v >= 0.0)
        {
            lo = k;
        } else {
            hi = k;
        }
    }
    oklab_to_lin([c[0], c[1] * lo, c[2] * lo]).map(|v| v.max(0.0))
}

pub fn luminance(c: C3) -> f32 {
    0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
}

/// Euclidean distance (in Oklab this is the usual deltaE_ok, ~0.02 = just noticeable).
pub fn dist(a: C3, b: C3) -> f32 {
    let d = [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    (d[0] * d[0] + d[1] * d[1] + d[2] * d[2]).sqrt()
}

pub fn mix(a: C3, b: C3, t: f32) -> C3 {
    [
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
    ]
}

pub fn scale(a: C3, k: f32) -> C3 {
    [a[0] * k, a[1] * k, a[2] * k]
}

pub fn max3(c: C3) -> f32 {
    c[0].max(c[1]).max(c[2])
}

/// Makes a linear colour displayable: no negative channels and, if a channel is
/// above 1, the whole colour is scaled down so its hue survives.
pub fn clip_hue(c: C3) -> C3 {
    let c = [c[0].max(0.0), c[1].max(0.0), c[2].max(0.0)];
    let m = max3(c);
    if m > 1.0 { scale(c, 1.0 / m) } else { c }
}

/// HSV (all 0..1, hue wrapping) to RGB 0..1, in whatever space `v` is in.
pub fn hsv(h: f32, s: f32, v: f32) -> C3 {
    let i = (h * 6.0).floor();
    let f = h * 6.0 - i;
    let (p, q, t) = (v * (1.0 - s), v * (1.0 - f * s), v * (1.0 - (1.0 - f) * s));
    match (i as i32).rem_euclid(6) {
        0 => [v, t, p],
        1 => [q, v, p],
        2 => [p, v, t],
        3 => [p, q, v],
        4 => [t, p, v],
        _ => [v, p, q],
    }
}

pub fn smoothstep(e0: f32, e1: f32, x: f32) -> f32 {
    let t = ((x - e0) / (e1 - e0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// The firmware's 8-bit gamma table (lamp15 native firmware 0.2.0,
/// `s_gamma22_90`: 2.2 gamma, capped at 230 against brownout). Maps a DRGB byte to
/// the WS2812 wire value; used to pick bytes that hit a wanted linear level.
#[rustfmt::skip]
pub const FW_GAMMA8: [u8; 256] = [
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2,
    2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 6, 6, 6, 7,
    7, 7, 8, 8, 8, 9, 9, 10, 10, 10, 11, 11, 12, 12, 13, 13,
    14, 14, 15, 15, 16, 16, 17, 17, 18, 19, 19, 20, 20, 21, 22, 22,
    23, 24, 24, 25, 26, 26, 27, 28, 29, 29, 30, 31, 32, 32, 33, 34,
    35, 36, 36, 37, 38, 39, 40, 41, 42, 43, 43, 44, 45, 46, 47, 48,
    49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 61, 62, 63, 64, 65,
    66, 67, 68, 70, 71, 72, 73, 74, 76, 77, 78, 79, 81, 82, 83, 85,
    86, 87, 89, 90, 91, 93, 94, 95, 97, 98, 100, 101, 103, 104, 105, 107,
    108, 110, 111, 113, 114, 116, 118, 119, 121, 122, 124, 126, 127, 129, 130, 132,
    134, 135, 137, 139, 140, 142, 144, 146, 147, 149, 151, 153, 154, 156, 158, 160,
    162, 164, 165, 167, 169, 171, 173, 175, 177, 179, 181, 183, 185, 187, 189, 191,
    193, 195, 197, 199, 201, 203, 205, 207, 209, 211, 213, 215, 218, 220, 222, 224,
    226, 228, 230, 230, 230, 230, 230, 230, 230, 230, 230, 230, 230, 230, 230, 230,
    230, 230, 230, 230, 230, 230, 230, 230, 230, 230, 230, 230, 230, 230, 230, 230,
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oklab_round_trip() {
        for c in [
            [1.0, 0.0, 0.0],
            [0.2, 0.5, 0.9],
            [0.01, 0.01, 0.01],
            [1.0, 1.0, 1.0],
        ] {
            let back = oklab_to_lin(lin_to_oklab(c));
            assert!(dist(c, back) < 1e-4, "{c:?} -> {back:?}");
        }
        let white = lin_to_oklab([1.0, 1.0, 1.0]);
        assert!((white[0] - 1.0).abs() < 1e-3 && white[1].abs() < 1e-3 && white[2].abs() < 1e-3);
    }

    #[test]
    fn srgb_round_trip_and_gamma_table_shape() {
        for i in 0..=255u8 {
            let x = f32::from(i) / 255.0;
            assert!((linear_to_srgb(srgb_to_linear(x)) - x).abs() < 1e-4);
        }
        assert_eq!(FW_GAMMA8.len(), 256);
        assert!(FW_GAMMA8.windows(2).all(|w| w[0] <= w[1]));
        assert_eq!(FW_GAMMA8[17], 0);
        assert_eq!(FW_GAMMA8[18], 1);
        assert_eq!(FW_GAMMA8[255], 230);
    }
}
