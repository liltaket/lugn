# LugnSelf: the Jag data

Health, sleep, activity and places for the Jag tab. Nothing here talks to a
server. The data stays on the phone.

```text
Sources/LugnSelf/
  Core/    models: access states, day activity, heart, workouts, the snapshot
  Sleep/   SleepAggregator: samples → nights with naps (pure, tested)
  Places/  PlaceClustering, PlaceHistory (pure, tested), PlaceBook (saved)
  Store/   SelfDataSource protocol, SelfStore (cache-first, read on appear)
  System/  HealthKit + pedometer source, VisitMonitor, SelfRuntime.bootstrap
  Demo/    DemoSelf: invented data for `-LugnSelfDemo YES` (Debug only)
Tests/LugnSelfTests/  sleep nights, place clustering and history, step merge
```

Tests run with the app scheme (`LugnSelf/LugnSelfTests` is a test target of
`Lugn`). The rules are plain value types, so a test needs no HealthKit or
CoreLocation.
