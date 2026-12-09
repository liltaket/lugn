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
                                           └▶ beat ODF ─▶ tempo + beat phase (one forward-filtered HMM, next beat ahead) ─▶ bar
             ─▶ LGAU v2 datagram, 100/s + at once on an event
Lugn         ─▶ clock map (sender ms → Lugn ms) ─▶ delay (speaker − lamp) ─▶ BeatClock + event queue
             ─▶ light program (mode + per-lamp tuning) ─▶ frames (rear: 40 LEDs; LB100: one zone)
```

## Analysis (lugn-audio)

All times are sample-exact on the sender's clock (48 kHz frames since start,
reported in ms).

- **Front end.** Mono, Hann window 1024, hop 240 (5 ms, 200 frames/s). Magnitudes
  into 24 log bands: single FFT bins below 400 Hz, then 3 per octave to 16 kHz;
  `L = ln(1 + 1000·power)`.
- **Flux** (SuperFlux): `d[b] = max(0, L_t[b] - max(L_{t-2}[b-1..b+1]))`. The max
  filter over neighbouring bands and the 10 ms lag suppress vibrato and slow
  swells.
- **Events**, each from its own candidate function, normalised by a running peak
  (decaying, about 3 s) and picked online (Böck et al. 2012: local maximum with a
  10 ms look-ahead, above the recent mean plus a margin and a floor, then a
  refractory time). Which instrument an onset is comes from where in the spectrum
  the energy was added, measured linearly per FFT bin over ±10 ms (low 30-150 Hz,
  body 150-400 Hz, noise 1.5-5 kHz, hat 7-16 kHz):
  - `kick`: low rise dominating, little noise; a bass note (no click, no noise) is
    not a kick;
  - `snare`: body or low with noise, and the noise must still ring 30 ms later
    (a hi-hat or a note's attack has died away by then);
  - `hat`: flux 7-16 kHz with flat increments;
  - `note`: flux 250-4000 Hz with peaky increments (tonalness = 1 − spectral
    flatness of the increments): synth stabs, chords, piano.
- **Beat ODF** (100 frames/s): the energy added at 150-400 Hz (snare and kick
  bodies, linear, normalised) plus 0.2 × the added low energy plus 0.6 × the plain
  log flux. Measured beat-to-off-beat contrast on drum and bass, house and hip-hop
  patterns: the 150-400 Hz term is the only feature above 1.5 on all of them; the
  plain flux, where off-beat hats and bass notes count as much, sits at 1.1-1.8.
- **Tempo and beat phase**: one model, the beat-level bar pointer state space of
  Krebs, Böck & Widmer (2015), filtered forward online. A state is a beat period
  (whole frames, 60-180 BPM) and a position in it; the position advances one frame
  per frame and the period changes only at a beat, `exp(-100·|τ'/τ − 1|)`. Onsets
  are expected in the first 1/16 of the period (`P = o`), elsewhere
  `P = (1 − o)/15`, with `o` the ODF / 4. Pulses above 180 BPM come out at half
  speed (drum and bass at 87). The time to the next beat is read from the filtered
  distribution every frame, so the next beat is known about one beat ahead; a beat
  is emitted when it is due, and one the model moved a frame earlier is emitted,
  not dropped.
- **Confidence**: how far the processed ODF on the last 8 beats stands above its
  mean, whether it stands above the off-beats (a grid half a beat wrong is not
  trusted), and how concentrated the tempo is, 0..1. Under 0.35 the grid is not
  trusted.
- **Bar**: four beats per bar; the downbeat phase that best explains chord changes
  (median whitened chroma per beat), kicks on 1 and 3 and snares on 2 and 4
  (decaying evidence over about 8 bars, with hysteresis).
- **Section**: short-term loudness (0.4 s) against the song's long-term level (10 s):
  `energy` 0..1; `build` rises with hat density and high energy over 4-8 s; a
  `drop` event marks the low end returning after at least 2 s without it.
- **Colour cues**: spectral centroid (1 s), chroma over 2 s: key pitch class
  (Krumhansl profiles), major/minor and how tonal the music is.

### Measuring it: `beatbench`

`cargo run --release --features bench --bin beatbench -- track.mp3 --ref track.json`
runs the analyser on a file exactly as live (same frames, same packets) and scores
it against reference beats: the share of beats within 70 ms of a reference beat
(all, and only those sent as trusted), beat F-measure at the same, half, double and
off-beat level, downbeat F, onset F and the median timing error. `--dump` writes
the events and states; `--odf` writes every onset function per frame for offline
analysis; `--lgau` every datagram as sent, which the engine tests' simulator
(`tests/support/music-light-sim.ts`) can play into a lamp. Synthetic patterns with exact beats come from
`SYNTH_OUT=dir cargo test write_synthetic -- --ignored`.

Results (December 2026), skipping the first 10 s:

| Material                                 | Beats within 70 ms | Tempo                 |
| ---------------------------------------- | ------------------ | --------------------- |
| 4 drum and bass tracks, 171-177 BPM      | 99, 94, 63, 95 %   | 174 (87 in breaks)    |
| same, previous cumulative-score tracker  | 96, 81, 68, 68 %   | 87, often 116         |
| synthetic patterns 96, 120, 128, 174 BPM | 99-100 %           | exact, downbeat F≥0.9 |

The weak track loses the phase in a breakdown and the outro, where kicks and
snares are sparse.

Played into the engine (default tuning, 2-140 s of two of the tracks), `puls`
peaks 1.1-1.3 times a second (half time), 90-92 % of the peaks within 70 ms of
a reference beat; `fest` 0.8-0.9 times a second, 98 % on a beat. Kick and snare
events are sparse in dense mixes (0.4-1 kick a second where about 1.5 sound):
a lower picking floor finds more, but counts bass notes as kicks, so `trummor`
stays quiet rather than wrong.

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
