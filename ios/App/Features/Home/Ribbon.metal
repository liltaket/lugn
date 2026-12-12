#include <metal_stdlib>
#include <SwiftUI/SwiftUI_Metal.h>
using namespace metal;

// Signed distance to a short, round-ended smile or eyelid.
static float arcStroke(float2 p, float width, float bend, float thickness) {
    float x = clamp(p.x, -width, width);
    return length(p - float2(x, bend * (1.0 - x * x / (width * width)))) - thickness;
}

[[ stitchable ]] half4 lugnRibbon(float2 position, half4 colour, float4 box,
                                  float phase, float twist, float scale, float pulse,
                                  float4 expression, half4 c0, half4 c1, half4 c2) {
    float sleep = expression.x, cinema = expression.y, blink = expression.z, music = expression.w;
    float size = min(box.z, box.w);
    float2 d = (position - box.xy - box.zw * 0.5) / (size * 0.5);
    float t = phase + twist;
    float sway = sin(phase * 2.6);
    float tilt = (0.055 + music * 0.12) * sway - sleep * 0.14;
    d = float2(cos(tilt) * d.x - sin(tilt) * d.y, sin(tilt) * d.x + cos(tilt) * d.y);
    d.y += 0.026 * sin(phase * 3.1) + 0.045 * pulse - 0.07 * sleep;
    d /= float2(1.0 + 0.076 * pulse, 1.0 - 0.085 * sleep + 0.022 * pulse) * scale;
    float radius = length(d);
    float a = atan2(d.y, d.x);
    float sweep = 2.0 * a + t;
    float bend = 3.0 * a - t * 0.75;
    float outer = 0.795 + 0.046 * sin(sweep) + 0.052 * cos(bend) + 0.022 * sin(4.0 * a + phase);
    float u = radius / outer;
    float aa = max(fwidth(u), 0.004);
    float alpha = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, u);
    if (alpha <= 0.0) return half4(0.0);

    // Pearl ridges wrap the outside. The quiet centre keeps the face legible.
    float3 base = mix(float3(c0.rgb), float3(c1.rgb), 0.5 + 0.5 * sin(a + t + pulse * 0.42));
    base = mix(base, float3(c2.rgb), 0.5 + 0.5 * cos(sweep + 0.7));
    float3 centre = mix(float3(c0.rgb), float3(c2.rgb), 0.5 + 0.45 * sin(t));
    base = mix(centre, base, smoothstep(0.08, 0.87, u));
    float rim = smoothstep(0.59, 0.98, u);
    float strands = sin(78.0 * a + 8.0 * u + phase * 2.5);
    float pearl = 0.16 + 0.08 * pulse - 0.13 * d.y + rim * (0.105 * strands - 0.22);
    pearl += (0.28 + 0.24 * pulse) * exp(-90.0 * powr(abs(u - 0.82), 2.0)) * (0.6 - 0.4 * sin(a + t));
    float3 rgb = mix(base, float3(1.0), max(0.0, pearl)) * (1.0 + min(0.0, pearl));
    rgb *= 1.0 - 0.19 * sleep;

    float2 p = d - float2(0.058 * sin(phase * 1.42), 0.025 * cos(phase * 1.7) - 0.04 * pulse);
    float2 eye = float2(abs(p.x) - 0.208, p.y + 0.095);
    float shut = max(sleep, max(blink, smoothstep(0.4, 0.82, pulse)));
    float openEye = length(float2(eye.x, max(abs(eye.y) - 0.061, 0.0))) - 0.048;
    float lid = arcStroke(eye, 0.084, mix(-0.054, 0.049, sleep), 0.025);
    float glasses = min(length(float2(eye.x, eye.y * 1.25)) - 0.167,
                        length(float2(max(0.0, abs(p.x) - 0.21), p.y + 0.13)) - 0.021);
    float eyes = mix(mix(openEye, lid, shut), glasses, cinema);
    float mouth = arcStroke(p - float2(0.0, 0.115), 0.157 + 0.04 * music - 0.07 * sleep,
                            0.092 + 0.053 * music + 0.041 * pulse - 0.06 * sleep, 0.028 + 0.027 * pulse);
    float blush = length((eye - float2(0.094, 0.194)) * float2(1.0, 1.9));
    rgb = mix(rgb, float3(1.0, 0.47, 0.66), (0.2 + 0.37 * pulse) * (1.0 - smoothstep(0.02, 0.15, blush)));
    rgb = mix(rgb, float3(0.072, 0.065, 0.16), 1.0 - smoothstep(-0.009, 0.009, min(eyes, mouth)));
    return half4(half3(rgb * alpha), half(alpha));
}
