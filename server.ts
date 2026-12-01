// Minimal local server: indexes Rewind chunks (read-only, in place) and serves them to the UI.
import { readdir, stat, mkdir } from "node:fs/promises"
import { join } from "node:path"

const CHUNKS =
  process.env.CHUNKS_DIR ??
  join(
    process.env.HOME!,
    "Library/Application Support/com.memoryvault.MemoryVault/chunks"
  )
const PORT = Number(process.env.PORT ?? 4747)
const CACHE = join(import.meta.dir, ".cache/index.json")
const PUBLIC = join(import.meta.dir, "public")

// Timing: the real per-frame timestamps live in Rewind's encrypted DB. Without it, a chunk
// spans file birthtime → mtime (when the encoder opened / closed it), with frames spread evenly.
// Fallback when that span looks wrong: mtime is the end, and the start is the previous chunk's
// end if close, else n × NOMINAL_FRAME_MS earlier.
const MAX_SPAN_MS = 3600e3
const CONTIGUOUS_GAP_MS = 15 * 60e3
const NOMINAL_FRAME_MS = 2000

type Probe = {
  m: number
  size: number
  n: number
  fps: number
  w: number
  h: number
  codec: string
}
type Row = [
  rel: string,
  start: number,
  end: number,
  n: number,
  fps: number,
  w: number,
  h: number,
  codec: string
]

const status = { ready: false, done: 0, total: 0, error: "" }
let indexJson = ""

async function walk() {
  const files: { rel: string; m: number; b: number; size: number }[] = []
  for (const ym of (await readdir(CHUNKS)).filter((d) => /^\d{6}$/.test(d))) {
    for (const d of (await readdir(join(CHUNKS, ym))).filter((d) =>
      /^\d{2}$/.test(d)
    )) {
      const ids = (await readdir(join(CHUNKS, ym, d))).filter((f) =>
        /^[0-9a-v]{20}$/.test(f)
      )
      await Promise.all(
        ids.map(async (id) => {
          const rel = `${ym}/${d}/${id}`
          const s = await stat(join(CHUNKS, rel))
          files.push({ rel, m: s.mtimeMs, b: s.birthtimeMs, size: s.size })
        })
      )
    }
  }
  return files
}

async function probe(path: string): Promise<Omit<Probe, "m" | "size"> | null> {
  const p = Bun.spawn(
    [
      "ffprobe",
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=codec_name,width,height,nb_frames,r_frame_rate:format=duration",
      "-of",
      "json",
      path
    ],
    { stdout: "pipe", stderr: "ignore" }
  )
  const txt = await new Response(p.stdout).text()
  await p.exited
  try {
    const j = JSON.parse(txt)
    const s = j.streams?.[0]
    if (!s) return null
    const [a, b] = String(s.r_frame_rate).split("/").map(Number)
    const fps = a / b
    let n = Number(s.nb_frames)
    if (!Number.isFinite(n) || n <= 0)
      n = Math.round(Number(j.format?.duration) * fps)
    if (!Number.isFinite(n) || n <= 0 || !Number.isFinite(fps) || fps <= 0)
      return null
    return { n, fps, w: s.width, h: s.height, codec: s.codec_name }
  } catch {
    return null
  }
}

async function saveCache(data: Record<string, Probe>) {
  await mkdir(join(import.meta.dir, ".cache"), { recursive: true })
  await Bun.write(CACHE, JSON.stringify(data))
}

async function buildIndex() {
  let cache: Record<string, Probe> = {}
  try {
    cache = await Bun.file(CACHE).json()
  } catch {}

  const files = await walk()
  status.total = files.length
  const probes: Record<string, Probe> = {}
  const birth = new Map(files.map((f) => [f.rel, f.b]))
  let i = 0
  await Promise.all(
    Array.from({ length: 16 }, async () => {
      while (i < files.length) {
        const f = files[i++]
        const c = cache[f.rel]
        if (c && c.m === f.m && c.size === f.size) probes[f.rel] = c
        else {
          const p = await probe(join(CHUNKS, f.rel))
          if (p) probes[f.rel] = { ...p, m: f.m, size: f.size }
        }
        if (++status.done % 2000 === 0) {
          console.log(`indexed ${status.done}/${status.total}`)
          await saveCache({ ...cache, ...probes }) // survive interrupted first runs
        }
      }
    })
  )
  await saveCache(probes)

  const sorted = Object.entries(probes).sort(
    ([ra, a], [rb, b]) => a.m - b.m || (ra < rb ? -1 : 1)
  )
  const rows: Row[] = []
  let prevEnd = -Infinity
  for (const [rel, p] of sorted) {
    let end = p.m
    const b = birth.get(rel)!
    let start: number
    if (end - b > 0 && end - b <= MAX_SPAN_MS) start = b
    else {
      start =
        end - prevEnd <= CONTIGUOUS_GAP_MS
          ? prevEnd
          : end - p.n * NOMINAL_FRAME_MS
      start = Math.min(Math.max(start, prevEnd), end - 1000)
    }
    rows.push([
      rel,
      Math.round(start),
      Math.round(end),
      p.n,
      p.fps,
      p.w,
      p.h,
      p.codec
    ])
    prevEnd = Math.max(prevEnd, end)
  }
  rows.sort((a, b) => a[1] - b[1]) // client binary-searches by start
  indexJson = JSON.stringify({ chunks: rows })
  status.ready = true
  console.log(
    `index ready: ${rows.length} chunks (${files.length - rows.length} unreadable skipped)`
  )
}

function serveChunk(req: Request, path: string) {
  const f = Bun.file(path)
  const size = f.size
  const base = {
    "content-type": "video/mp4",
    "accept-ranges": "bytes",
    "cache-control": "private, max-age=86400"
  }
  const r = req.headers.get("range")?.match(/bytes=(\d*)-(\d*)/)
  if (!r)
    return new Response(f, {
      headers: { ...base, "content-length": String(size) }
    })
  let start = r[1] ? Number(r[1]) : size - Number(r[2])
  let end = r[1] && r[2] ? Number(r[2]) : size - 1
  start = Math.max(0, start)
  end = Math.min(end, size - 1)
  if (start > end)
    return new Response(null, {
      status: 416,
      headers: { "content-range": `bytes */${size}` }
    })
  return new Response(f.slice(start, end + 1), {
    status: 206,
    headers: {
      ...base,
      "content-range": `bytes ${start}-${end}/${size}`,
      "content-length": String(end - start + 1)
    }
  })
}

const STATIC: Record<string, string> = {
  "/": "index.html",
  "/app.js": "app.js",
  "/style.css": "style.css"
}

Bun.serve({
  hostname: "127.0.0.1", // screen history: never expose beyond localhost
  port: PORT,
  async fetch(req) {
    const { pathname } = new URL(req.url)
    if (STATIC[pathname])
      return new Response(Bun.file(join(PUBLIC, STATIC[pathname])))
    if (pathname === "/api/index") {
      if (status.ready)
        return new Response(indexJson, {
          headers: { "content-type": "application/json" }
        })
      return Response.json(status, { status: 202 })
    }
    const m = pathname.match(/^\/chunk\/(\d{6}\/\d{2}\/[0-9a-v]{20})$/)
    if (m) {
      const path = join(CHUNKS, m[1])
      if (!(await Bun.file(path).exists()))
        return new Response("not found", { status: 404 })
      return serveChunk(req, path)
    }
    return new Response("not found", { status: 404 })
  }
})

console.log(`rewind-machine → http://127.0.0.1:${PORT}  (chunks: ${CHUNKS})`)
buildIndex().catch((e) => {
  status.error = String(e)
  console.error(e)
})
