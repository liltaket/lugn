#include <metal_stdlib>
#include <SwiftUI/SwiftUI_Metal.h>
using namespace metal;

// Hem's ribbon: a hollow, ribbed, pearlescent ring. Polar coordinates stay
// fixed; only the two contours, the light and the three palette colours
// change, so the strands flow through a scene change without a cut. The
// same maths as the approved design's canvas drawing, per pixel.
//
// box: the view's bounds. phase/twist/scale/pulse come from `RibbonEngine`.
[[ stitchable ]] half4 lugnRibbon(float2 position, half4 colour, float4 box,
                                  float phase, float twist, float scale, float pulse,
                                  half4 c0, half4 c1, half4 c2) {
    const float turn = 6.2831853;
    float size = min(box.z, box.w);
    float2 centre = box.xy + box.zw * 0.5;
    float2 d = (position - centre) / (size * 0.5);
    float radius = length(d);
    float a = atan2(d.y, d.x);

    float t = phase + twist;
    float sweep = 2.0 * a + t;
    float bend = 3.0 * a - t * 0.75;
    float breath = scale * (1.0 + 0.017 * sin(phase * 1.7) + 0.032 * pulse);
    float outer = (0.816 + 0.055 * sin(sweep) + 0.06 * cos(bend) + 0.027 * sin(a + phase * 0.6)) * breath;
    float inner = (0.308 + 0.064 * sin(sweep + 0.94) + 0.04 * cos(bend - 1.0) + 0.09 * sin(a + t) - 0.03 * pulse) * breath;
    float u = (radius - inner) / (outer - inner);
    if (u <= 0.0 || u >= 1.0) {
        return half4(0.0);
    }

    float shine = 0.12 * sin(sweep + 0.8) + 0.065 * sin(bend - 1.6) + 0.05 * pulse;
    float hue = fract(a / turn + 1.06 + 0.073 * sin(t * 0.71) + 0.03 * sin(3.0 * a + phase)) * 3.0;
    float i = floor(hue);
    float w = (1.0 - cos((hue - i) * 3.14159265)) * 0.5;
    float3 from = i < 1.0 ? float3(c0.rgb) : (i < 2.0 ? float3(c1.rgb) : float3(c2.rgb));
    float3 to = i < 1.0 ? float3(c1.rgb) : (i < 2.0 ? float3(c2.rgb) : float3(c0.rgb));
    float3 base = mix(from, to, w);

    float wave = sin(a * 86.0 + u * 5.0 + phase * 1.8);
    float light = shine + 0.105 * wave + 0.27 * sin(u * 3.14) + 0.13 * sin(6.28 * u + 1.6 + 3.0 * a);
    float shadow = 0.68 + 0.32 * min(1.0, u * 7.0) + (1.0 - u) * 0.03;
    float3 lit = light > 0.0 ? base + light * (1.0 - base) : base + light * base;
    float3 rgb = clamp(shadow * lit * 1.09 - 18.0 / 255.0, 0.0, 1.0);
    // A soft edge a few pixels wide, whatever the size.
    float edge = max(54.0, size / 6.0);
    float alpha = min(1.0, min(u * edge, (1.0 - u) * edge));
    return half4(half3(rgb * alpha), half(alpha));
}
