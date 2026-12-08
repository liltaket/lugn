# Music light: analysis, wire format and light programs

Implementation notes for [LIGHTING § Music-reactive light](../LIGHTING.md#music-reactive-light).

The lamps follow the **rhythm**, not the signal. The computer that plays the
music finds the beat grid (tempo, beat phase, bar position) and discrete
drum and note events; Lugn draws light from the grid and the events only,
shaped by envelopes and by the beat phase. No light follows an instantaneous
level, so nothing shimmers with a bass line or a pad.

```
PC output ─▶ lugn-audio (Rust, agents/linux/ambilight/src/beat/)
             STFT 1024/5 ms ─▶ log bands ─▶ flux per band ─▶ events (kick, snare, hat, note)
                                           └▶ beat ODF ─▶ tempo (ACF + comb + HMM) ─▶ beat phase (cumulative score, prediction) ─▶ bar
             ─▶ LGAU v2 datagram, 100/s + at once on an event
Lugn         ─▶ clock map (sender ms → Lugn ms) ─▶ delay (speaker − lamp) ─▶ BeatClock + event queue
             ─▶ light program (mode + per-lamp tuning) ─▶ frames (rear: 40 LEDs; LB100: one zone)
```

## Analysis (lugn-audio)

All times are sample-exact on the sender's clock (48 kHz frames since start,
reported in ms).

- **Front end.** Mono, Hann window 1024, hop 240 (5 ms, 200 frames/s). Magnitudes
  into 30 log bands (3 per octave, 30 Hz-16 kHz); `L = ln(1 + |X|)`.
- **Flux** (SuperFlux): `d[b] = max(0, L_t[b] - max(L_{t-3}[b-1..b+1]))`. The max
  filter over neighbouring bands and the 15 ms lag suppress vibrato and slow
  swells.
- **Events**, each from its own onset function, normalised by a running scale
  (decaying 98th-percentile peak, about 4 s), peak-picked with a 10 ms look-ahead,
  an adaptive threshold (mean + k·deviation over 250 ms) and a refractory time:
  - `kick`: flux 30-150 Hz, weighted up when the 1.5-5 kHz click rises in the same
    frame (a bass note has no click);
  - `snare`: geometric mean of flux 150-400 Hz and noise flux 1.5-8 kHz;
  - `hat`: flux 7-16 kHz with flat increments;
  - `note`: flux 250-4000 Hz with peaky increments (tonalness = 1 − spectral
    flatness of the increments): synth stabs, chords, piano.
- **Beat ODF**: weighted flux sum (low and mid emphasised), 100 frames/s.
- **Tempo**: every 0.25 s, autocorrelation of the last 8 s of the beat ODF, a comb
  over 1-4 multiples, tempo states 60-200 BPM in 0.5 BPM steps, a log-normal prior
  (centre 120 BPM) and an online Viterbi with a narrow transition so the tempo does
  not jump between octaves.
- **Beat phase**: cumulative score `C[t] = (1-α)·odf[t] + α·max_v W(v)·C[t+v]`,
  `W` log-Gaussian around the beat period, α 0.9. Halfway between beats the next beat
  is predicted from the future score; the beat is emitted when it is due. The
  prediction is sent ahead, so Lugn can place a flash on a beat that a delayed
  speaker has not played yet.
- **Confidence**: how much of the beat ODF's energy lands on the beat grid (last 6 s)
  and how stable the tempo is, 0..1. Under about 0.35 the grid is not trusted.
- **Bar**: four beats per bar; the downbeat phase that best explains note/chord
  changes and kicks on 1 and 3 and snares on 2 and 4 (decaying evidence over about
  8 bars, with hysteresis).
- **Section**: short-term loudness (0.4 s) against the song's long-term level (10 s):
  `energy` 0..1; `build` rises with hat density and high energy over 4-8 s; a
  `drop` event marks the low end returning after at least 2 s without it.
- **Colour cues**: spectral centroid (1 s), chroma over 2 s: key pitch class,
  major/minor and how tonal the music is.

## LGAU v2 datagram

72 bytes, little endian. Sent every 10 ms while music plays, at once when an event
is found, twice a second while silent.

| Byte  | Field                                                                                                              |
| ----- | ------------------------------------------------------------------------------------------------------------------ |
| 0..4  | `LGAU`                                                                                                             |
| 4     | version `2`                                                                                                        |
| 5     | flags: bit 0 silent, bit 1 beat grid trusted, bit 2 bar trusted                                                    |
| 6..8  | sequence u16                                                                                                       |
| 8..12 | sender time of sending, ms u32 (sender's monotonic clock, wraps)                                                   |
| 12-13 | tempo, BPM × 100, u16 (0 = none)                                                                                   |
| 14    | beat confidence 0..255                                                                                             |
| 15    | bar confidence 0..255                                                                                              |
| 16-17 | next beat: ms after the sending time, u16                                                                          |
| 18    | next beat's index in the bar 0..3                                                                                  |
| 19    | loudness, (dBFS + 90) × 2.5                                                                                        |
| 20-21 | beat counter u16 (the next beat's number, wraps)                                                                   |
| 22-23 | reserved 0                                                                                                         |
| 24-47 | the last 4 events, newest first, 6 bytes each (below)                                                              |
| 48    | energy 0..255 (section loudness)                                                                                   |
| 49    | build 0..255                                                                                                       |
| 50-52 | slow band levels low, mid, high 0..255 (300 ms, for colour, not motion)                                            |
| 53    | spectral centroid: 0 = 100 Hz .. 255 = 10 kHz (log)                                                                |
| 54    | key: bits 0-3 pitch class (0 = C), bit 4 minor, bits 5-7 tonal 0..7                                                |
| 55    | percussiveness 0..255                                                                                              |
| 56-63 | band flux 8 × u8: max since the last datagram, bands 30-60, 60-120, 120-250, 250-500, 500-1k, 1-2k, 2-5k, 5-16k Hz |
| 64-71 | reserved 0                                                                                                         |

Event (6 bytes): type u8 (0 none, 1 kick, 2 snare, 3 hat, 4 note, 5 drop, 6 beat,
7 downbeat), strength u8, age u16 (ms before the sending time; events are
sent several times, so a lost datagram loses nothing), id u16 (counter per
sender, wraps; dedupe on it). A `beat` event is the emitted grid beat at its
predicted time (it may lie a few ms in the future: age is then 0 and the
`next beat` field says when).

## Lugn side

- **Clock map**: `offset = min(receivedAt − senderMs)` over the last 5 s (the
  fastest datagram has the least network delay); a sender restart or a jump of
  more than 50 ms resets it. Event time in Lugn = `senderMs − age + offset`.
- **Delay**: each lamp is drawn at `event time + delayMs`, where `delayMs` is the
  speaker's delay after the computer's output minus the lamp's own latency
  (`musicReactive.lamps.<target>.delayMs`, default from
  `musicReactive.speakerDelayMs` − 15 ms). Events are held in a queue until due.
- **BeatClock**: beat phase (beats since a reference, fractional) and bar phase
  extrapolated from the last datagram's `next beat` and tempo, slewed (not jumped)
  towards each new estimate (at most 8 % of a beat per beat). Confidence fades the
  grid-locked layers in and out over 2 s.
- **Light programs** (modes) are data: layers that react to triggers with effects;
  every lamp can scale or override the numbers.

| Mode (Hub name)        | What it does                                                                                                                 |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `album` (Albumfärger)  | the calm artwork look; nothing follows the music                                                                             |
| `andas` (Andas i takt) | the look breathes with the beat (dips 8-12 % between beats, a little more before the downbeat)                               |
| `puls` (Mjuk puls)     | a soft swell on the kick or the beat, half a beat long; snare a faint warm accent                                            |
| `trummor` (Trummor)    | kick: flash from the bar's ends inwards; snare: accent colour in the middle; hi-hat: faint sparkles                          |
| `snurr` (Snurr)        | the artwork gradient turns along the bar in time (one turn per two bars), a step on every beat, next colours on the downbeat |
| `fest` (Fest)          | colour on every beat, chases, sparkles, a burst on a drop; scaled by section energy                                          |

A one-zone lamp (LB100) uses the same programs reduced to one colour (spatial
effects become level and colour). Every program respects the lamp's caps
(`maxBoost`, `minLevel`) and, on the LB100, the supply-step guard.

### As built (`src/core/music-light/`)

Pure TypeScript (no Node imports), so a browser workbench can bundle it:
`MusicFeed` (one per sender: clock map, deduplicated events, grid
observations, section values), `MusicLamp` (one per lamp: its BeatClock,
delay queue and the hits its mode scheduled; `renderBar`, `renderZone`),
modes as data in `modes.ts`; the decoder and an encoder are in
`src/adapters/lgau.ts`. Details the notes above leave open, as settled:

- **Clock map.** A sample more than 50 ms under the offset (the sender's clock
  jumped ahead) resets at once; one more than 50 ms over it must stay so for
  0.5 s (a delay spike is not a jump); a sender clock going back more than 1 s
  is a restart. Event ids are forgotten on a reset and after a 2 s pause.
- **Lamp time.** Each lamp runs at `now − delayMs`; grid observations and
  events are applied when due on that timeline. Grid beats are scheduled
  120 ms ahead, so an attack peaks on the beat. The wire's `beat` and
  `downbeat` events are not used: grid triggers come from the BeatClock.
- **Quantize.** While the grid is trusted (weight ≥ 0.5), an event within
  0.3 of a grid slot (beat, eighth or sixteenth, per layer) snaps to it and
  one further off is dropped; otherwise events play as they come. Hits of one
  layer within 30 ms are one hit (a kick on the beat and the grid beat make
  one swell). Layers ignore events under their `minStrength`.
- **Relock.** A phase error over half a beat fades the grid out in 0.25 s and
  then jumps; a new bar position waits until the bar-locked layers have faded
  out.
- **Stale.** Once no datagram arrived for 300 ms (or silent), nothing new is
  scheduled; everything already scheduled fades with `liveness` (1 s), so the
  calm look returns exactly.
