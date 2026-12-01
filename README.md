# Rewind Machine

Local viewer for Rewind.ai screen-recording chunks, with a surveillance-HUD look.

```sh
bun install && bun start   # → http://127.0.0.1:4747
```

Reads chunks in place from `~/Library/Application Support/com.memoryvault.MemoryVault/chunks`
(override with `CHUNKS_DIR`). The first run probes every chunk with `ffprobe` and caches
metadata in `.cache/index.json`. Needs `ffprobe` on `PATH`. Use Safari or Chrome, since most chunks are HEVC.

Keys: space play/pause · ←/→ frame · ⇧←/→ chunk · [ ] rate · G go to · F fit all · D fit day ·
scroll zoom · ⇧scroll pan.

Timestamps are estimated from each chunk file's birth → modified time (Rewind's real per-frame times are in its encrypted DB).
