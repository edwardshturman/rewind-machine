// Rewind Machine client: timeline + double-buffered chunk player.
const $ = (id) => document.getElementById(id)
const BASE_FPS = 30 // "1×" = 30 captured frames per second of playback
const RATES = [0.25, 0.5, 1, 2, 4, 8]

/** @type {{rel:string,s:number,e:number,n:number,fps:number,w:number,h:number,codec:string}[]} */
let chunks = []
const st = { t: 0, i: -1, f: 0, playing: false, rate: 0.25 }
let view = { a: 0, b: 1 } // visible timeline window (ms)

// ---------- boot ----------
async function boot() {
  for (;;) {
    const r = await fetch("/api/index")
    const j = await r.json()
    if (r.status === 200) {
      chunks = j.chunks.map(([rel, s, e, n, fps, w, h, codec]) => ({
        rel,
        s,
        e,
        n,
        fps,
        w,
        h,
        codec
      }))
      break
    }
    if (j.error) {
      $("boot-msg").textContent = "INDEX FAILURE"
      $("boot-count").textContent = j.error
      return
    }
    $("boot-bar").style.width = `${j.total ? (100 * j.done) / j.total : 0}%`
    $("boot-count").textContent =
      `${j.done.toLocaleString()} / ${j.total.toLocaleString() || "?"} CHUNKS`
    await new Promise((r) => setTimeout(r, 400))
  }
  if (!chunks.length) {
    $("boot-msg").textContent = "NO CHUNKS FOUND"
    return
  }
  $("boot").classList.add("done")

  const first = chunks[0].s,
    last = chunks.at(-1).e
  $("span").textContent = `${fmtDate(first)} – ${fmtDate(last)}`

  const fromHash = Number(new URLSearchParams(location.hash.slice(1)).get("t"))
  const t0 = Number.isFinite(fromHash) && fromHash > 0 ? fromHash : last
  fitAround(t0, 86400e3)
  seek(t0)
  resize()
  requestAnimationFrame(loop)
}

// ---------- time / format (browser locale: date order, 12/24h, month names) ----------
const pad = (n, w = 2) => String(n).padStart(w, "0")
const dtf = (o) => new Intl.DateTimeFormat(undefined, o)
const FMT = {
  date: dtf({ year: "numeric", month: "2-digit", day: "2-digit" }),
  dateDow: dtf({
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }),
  time: dtf({ hour: "2-digit", minute: "2-digit", second: "2-digit" }),
  hm: dtf({ hour: "numeric", minute: "2-digit" }),
  monthDay: dtf({ month: "short", day: "numeric" }),
  dowMonthDay: dtf({ weekday: "short", month: "short", day: "numeric" }),
  month: dtf({ month: "short" }),
  year: dtf({ year: "numeric" })
}
// DOM text is uppercased by CSS; canvas labels need it done here
const up = (s) => s.toUpperCase()
const fmtDate = (t) => FMT.date.format(t)
const fmtTime = (t) => FMT.time.format(t)

// index of last chunk with s <= t (or -1)
function floorIdx(t) {
  let lo = 0,
    hi = chunks.length - 1,
    ans = -1
  while (lo <= hi) {
    const m = (lo + hi) >> 1
    if (chunks[m].s <= t) {
      ans = m
      lo = m + 1
    } else hi = m - 1
  }
  return ans
}
// chunk containing t, or the nearest one if t is in a gap
function nearestIdx(t) {
  const i = floorIdx(t)
  if (i < 0) return 0
  if (t <= chunks[i].e || i === chunks.length - 1) return i
  return t - chunks[i].e <= chunks[i + 1].s - t ? i : i + 1
}
const frameTime = (c, f) => c.s + ((f + 0.5) / c.n) * (c.e - c.s)

// ---------- player (two <video>s; the back one loads + seeks, then swaps in) ----------
const vids = [$("va"), $("vb")]
let frontIdx = 0
const front = () => vids[frontIdx]
const back = () => vids[1 - frontIdx]
let shown = -1 // chunk index displayed by front
let loading = -1 // chunk index loading in back
front().classList.add("front")

function seek(t) {
  const i = nearestIdx(t)
  const c = chunks[i]
  t = Math.min(Math.max(t, c.s), c.e)
  const f = Math.min(c.n - 1, Math.floor(((t - c.s) / (c.e - c.s)) * c.n))
  show(i, f, t)
}

function show(i, f, t = frameTime(chunks[i], f)) {
  st.i = i
  st.f = f
  st.t = t
  if (i === shown) {
    if (loading !== -1) {
      loading = -1
      back().removeAttribute("src")
      back().load()
    }
    seekVideo(front(), chunks[i], f)
    return
  }
  if (i === loading) return // target frame applied once it's ready
  loading = i
  const b = back()
  b.dataset.i = String(i)
  b.dataset.ready = ""
  b.src = `/chunk/${chunks[i].rel}`
}

function seekVideo(v, c, f) {
  const target = (f + 0.5) / c.fps
  if (Math.abs(v.currentTime - target) > 0.5 / c.fps) v.currentTime = target
}

for (const v of vids) {
  v.addEventListener("loadedmetadata", () => {
    if (v !== back() || Number(v.dataset.i) !== loading) return
    v.dataset.ready = "1"
    v.currentTime = (st.f + 0.5) / chunks[loading].fps
  })
  v.addEventListener("seeked", () => {
    if (v !== back() || Number(v.dataset.i) !== loading || !v.dataset.ready)
      return
    // swap
    front().pause()
    front().classList.remove("front")
    v.classList.add("front")
    frontIdx = 1 - frontIdx
    shown = loading
    loading = -1
    if (st.i === shown) seekVideo(v, chunks[shown], st.f)
    applyRate()
    layoutFrame()
    if (st.playing) v.play().catch(() => {})
  })
  v.addEventListener("ended", () => {
    if (v !== front() || !st.playing) return
    if (shown + 1 < chunks.length) show(shown + 1, 0)
    else setPlaying(false)
  })
  v.addEventListener("error", () => {
    if (Number(v.dataset.i) === loading) {
      $("ftag-load").textContent = "SIGNAL LOST"
      loading = -1
    }
  })
}

function applyRate() {
  const c = chunks[shown]
  if (!c) return
  // browsers cap playbackRate (Chrome: 16), which only matters for the old 0.5 fps chunks
  front().playbackRate = Math.min(16, (BASE_FPS * st.rate) / c.fps)
}

function setPlaying(p) {
  st.playing = p
  if (p) {
    applyRate()
    if (loading === -1)
      front()
        .play()
        .catch(() => {})
  } else front().pause()
}

function step(df) {
  setPlaying(false)
  let i = st.i,
    f = st.f + df
  if (f < 0) {
    if (i === 0) return
    i--
    f = chunks[i].n - 1
  } else if (f >= chunks[i].n) {
    if (i === chunks.length - 1) return
    i++
    f = 0
  }
  show(i, f)
  follow()
}
function stepChunk(d) {
  setPlaying(false)
  const i = Math.min(chunks.length - 1, Math.max(0, st.i + d))
  show(i, 0)
  follow()
}

// ---------- frame layout (fit video aspect into stage, brackets hug the image) ----------
function layoutFrame() {
  const c = chunks[st.i]
  if (!c) return
  const vp = $("viewport")
  const cs = getComputedStyle(vp)
  const availW =
    vp.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)
  const availH =
    vp.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom)
  const s = Math.max(0, Math.min(availW / c.w, availH / c.h))
  $("frame").style.width = `${Math.floor(c.w * s)}px`
  $("frame").style.height = `${Math.floor(c.h * s)}px`
}

// ---------- timeline ----------
const cv = $("tl")
const ctx = cv.getContext("2d")
let W = 0,
  H = 0,
  dpr = 1
const OV_H = 16 // overview strip
const PAD = 14
let hoverX = -1

function resize() {
  dpr = devicePixelRatio || 1
  W = cv.clientWidth
  H = cv.clientHeight
  cv.width = W * dpr
  cv.height = H * dpr
  layoutFrame()
}
addEventListener("resize", resize)
new ResizeObserver(layoutFrame).observe($("viewport"))

const span = () => view.b - view.a
const xOf = (t) => PAD + ((t - view.a) / span()) * (W - 2 * PAD)
const tOf = (x) => view.a + ((x - PAD) / (W - 2 * PAD)) * span()
const fullA = () => chunks[0].s,
  fullB = () => chunks.at(-1).e
const ovX = (t) => PAD + ((t - fullA()) / (fullB() - fullA())) * (W - 2 * PAD)
const ovT = (x) => fullA() + ((x - PAD) / (W - 2 * PAD)) * (fullB() - fullA())

function clampView() {
  const full = fullB() - fullA()
  let s = Math.min(Math.max(span(), 60e3), full * 1.1)
  const mid = Math.min(Math.max((view.a + view.b) / 2, fullA()), fullB())
  view = { a: mid - s / 2, b: mid + s / 2 }
}
function fitAround(t, s) {
  view = { a: t - s / 2, b: t + s / 2 }
  clampView()
}
function follow() {
  const m = span() * 0.04
  if (st.t < view.a + m || st.t > view.b - m) {
    const s = span()
    view = { a: st.t - s * 0.25, b: st.t + s * 0.75 }
    clampView()
  }
}

const STEPS = [
  ["m", 60e3],
  ["m", 5 * 60e3],
  ["m", 15 * 60e3],
  ["m", 30 * 60e3],
  ["h", 3600e3],
  ["h", 3 * 3600e3],
  ["h", 6 * 3600e3],
  ["h", 12 * 3600e3],
  ["d", 86400e3],
  ["w", 7 * 86400e3],
  ["mo", 30 * 86400e3],
  ["q", 91 * 86400e3]
]
function ticks() {
  const pxPerMs = (W - 2 * PAD) / span()
  const [unit, ms] = STEPS.find(([, ms]) => ms * pxPerMs >= 84) ?? STEPS.at(-1)
  const out = []
  const d = new Date(view.a)
  if (unit === "mo" || unit === "q") {
    const k = unit === "q" ? 3 : 1
    d.setDate(1)
    d.setHours(0, 0, 0, 0)
    d.setMonth(Math.floor(d.getMonth() / k) * k)
    while (+d <= view.b) {
      out.push([
        +d,
        up(d.getMonth() === 0 ? FMT.year.format(d) : FMT.month.format(d)),
        d.getMonth() === 0
      ])
      d.setMonth(d.getMonth() + k)
    }
  } else if (unit === "w" || unit === "d") {
    d.setHours(0, 0, 0, 0)
    if (unit === "w") d.setDate(d.getDate() - ((d.getDay() + 6) % 7))
    while (+d <= view.b) {
      out.push([
        +d,
        up(FMT.monthDay.format(d)),
        d.getDate() === 1
      ])
      d.setDate(d.getDate() + (unit === "w" ? 7 : 1))
    }
  } else {
    d.setHours(0, 0, 0, 0)
    let t = +d + Math.floor((view.a - +d) / ms) * ms
    for (; t <= view.b; t += ms) {
      const x = new Date(t)
      const midnight = x.getHours() === 0 && x.getMinutes() === 0
      out.push([
        t,
        up(midnight ? FMT.dowMonthDay.format(x) : FMT.hm.format(x)),
        midnight
      ])
    }
  }
  return out
}

function draw() {
  if (!chunks.length) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, W, H)
  ctx.font = `10px ui-monospace, "SF Mono", Menlo, monospace`
  ctx.textBaseline = "middle"
  const css = getComputedStyle(document.documentElement)
  const FG = css.getPropertyValue("--fg"),
    DIM = css.getPropertyValue("--dim"),
    FAINT = css.getPropertyValue("--faint")
  const Y = css.getPropertyValue("--yellow"),
    R = css.getPropertyValue("--red")

  // overview strip: whole archive density + current window
  const oy = 8
  ctx.fillStyle = FAINT
  ctx.fillRect(PAD, oy, W - 2 * PAD, OV_H - 6)
  ctx.fillStyle = DIM
  let lastX = -1
  for (const c of chunks) {
    const x = Math.floor(ovX(c.s))
    if (x !== lastX) {
      ctx.fillRect(x, oy, 1, OV_H - 6)
      lastX = x
    }
  }
  ctx.strokeStyle = Y
  ctx.lineWidth = 1
  const wa = Math.max(PAD, ovX(view.a)),
    wb = Math.min(W - PAD, ovX(view.b))
  ctx.strokeRect(wa + 0.5, oy - 2.5, Math.max(2, wb - wa), OV_H - 1)

  // main track
  const top = OV_H + 18,
    trackY = top + 22,
    trackH = 26
  ctx.fillStyle = "#0c0c0c"
  ctx.fillRect(PAD, trackY, W - 2 * PAD, trackH)

  // ticks
  for (const [t, label, major] of ticks()) {
    const x = Math.round(xOf(t)) + 0.5
    if (x < PAD || x > W - PAD) continue
    ctx.strokeStyle = major ? DIM : FAINT
    ctx.beginPath()
    ctx.moveTo(x, top + 8)
    ctx.lineTo(x, trackY + trackH + 6)
    ctx.stroke()
    ctx.fillStyle = major ? FG : DIM
    ctx.fillText(label, x + 4, top + 12)
  }

  // coverage
  ctx.fillStyle = "#cfcfcf"
  let i = Math.max(0, floorIdx(view.a))
  let runA = -1,
    runB = -1
  for (; i < chunks.length && chunks[i].s <= view.b; i++) {
    const a = xOf(chunks[i].s),
      b = xOf(chunks[i].e)
    if (runA < 0) {
      runA = a
      runB = b
    } else if (a - runB <= 1) runB = Math.max(runB, b)
    else {
      ctx.fillRect(runA, trackY + 6, Math.max(1, runB - runA), trackH - 12)
      runA = a
      runB = b
    }
  }
  if (runA >= 0)
    ctx.fillRect(runA, trackY + 6, Math.max(1, runB - runA), trackH - 12)

  // current chunk outline (when wide enough)
  const c = chunks[st.i]
  if (c) {
    const a = xOf(c.s),
      b = xOf(c.e)
    if (b - a > 6) {
      ctx.strokeStyle = Y
      ctx.strokeRect(a + 0.5, trackY + 2.5, b - a - 1, trackH - 5)
    }
  }

  // hover
  if (hoverX >= PAD && hoverX <= W - PAD) {
    ctx.strokeStyle = DIM
    ctx.setLineDash([2, 3])
    ctx.beginPath()
    ctx.moveTo(hoverX + 0.5, top + 18)
    ctx.lineTo(hoverX + 0.5, trackY + trackH + 4)
    ctx.stroke()
    ctx.setLineDash([])
    const ht = tOf(hoverX),
      label = up(`${fmtDate(ht)} ${fmtTime(ht)}`)
    const w = ctx.measureText(label).width + 10
    const lx = Math.min(Math.max(hoverX - w / 2, PAD), W - PAD - w)
    ctx.fillStyle = "#000"
    ctx.fillRect(lx, trackY + trackH + 10, w, 15)
    ctx.strokeStyle = DIM
    ctx.strokeRect(lx + 0.5, trackY + trackH + 10.5, w - 1, 14)
    ctx.fillStyle = FG
    ctx.fillText(label, lx + 5, trackY + trackH + 18)
  }

  // playhead
  const px = Math.round(xOf(st.t)) + 0.5
  if (px >= PAD - 1 && px <= W - PAD + 1) {
    ctx.strokeStyle = st.playing ? R : Y
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.moveTo(px, top + 16)
    ctx.lineTo(px, trackY + trackH + 4)
    ctx.stroke()
    ctx.fillStyle = st.playing ? R : Y
    ctx.beginPath()
    ctx.moveTo(px - 5, top + 14)
    ctx.lineTo(px + 5, top + 14)
    ctx.lineTo(px, top + 20)
    ctx.fill()
    ctx.lineWidth = 1
  }
}

// pointer: drag in track = scrub, click in overview = jump, wheel = zoom / pan
let drag = null
cv.addEventListener("pointerdown", (e) => {
  if (!chunks.length) return
  cv.setPointerCapture(e.pointerId)
  const inOverview = e.offsetY < OV_H + 10
  drag = { overview: inOverview, wasPlaying: st.playing }
  setPlaying(false)
  scrubTo(e.offsetX)
})
cv.addEventListener("pointermove", (e) => {
  hoverX = e.offsetX
  if (drag) scrubTo(e.offsetX)
})
cv.addEventListener("pointerleave", () => {
  hoverX = -1
})
cv.addEventListener("pointerup", () => {
  if (drag?.wasPlaying) setPlaying(true)
  drag = null
})
let pendingX = null
function scrubTo(x) {
  pendingX = x
}
cv.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault()
    if (!chunks.length) return
    if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      const d =
        (((e.shiftKey ? e.deltaY : 0) + e.deltaX) / (W - 2 * PAD)) * span()
      view = { a: view.a + d, b: view.b + d }
    } else {
      const anchor = tOf(e.offsetX),
        k = Math.exp(e.deltaY * 0.0025)
      view = {
        a: anchor - (anchor - view.a) * k,
        b: anchor + (view.b - anchor) * k
      }
    }
    clampView()
  },
  { passive: false }
)

// ---------- keyboard ----------
addEventListener("keydown", (e) => {
  if (!chunks.length || $("goto").open) return
  if (e.metaKey || e.ctrlKey || e.altKey) return
  const k = e.key
  if (k === " ") {
    e.preventDefault()
    setPlaying(!st.playing)
  } else if (k === "ArrowLeft") {
    e.preventDefault()
    e.shiftKey ? stepChunk(-1) : step(-1)
  } else if (k === "ArrowRight") {
    e.preventDefault()
    e.shiftKey ? stepChunk(1) : step(1)
  } else if (k === "[" || k === "]") {
    const i = RATES.indexOf(st.rate) + (k === "]" ? 1 : -1)
    st.rate = RATES[Math.min(RATES.length - 1, Math.max(0, i))]
    applyRate()
  } else if (k === "f") {
    view = { a: fullA(), b: fullB() }
    clampView()
  } else if (k === "d") fitAround(st.t, 86400e3)
  else if (k === "g") {
    e.preventDefault()
    const d = new Date(st.t - new Date(st.t).getTimezoneOffset() * 60e3)
    $("goto-in").value = d.toISOString().slice(0, 19)
    $("goto").showModal()
  }
})
$("goto").addEventListener("close", () => {
  if ($("goto").returnValue !== "ok") return
  const t = new Date($("goto-in").value).getTime()
  if (!Number.isFinite(t)) return
  setPlaying(false)
  seek(t)
  fitAround(st.t, Math.min(span(), 86400e3))
})

// ---------- main loop ----------
let lastHash = 0
function loop(now) {
  if (pendingX !== null) {
    const x = pendingX
    pendingX = null
    if (drag?.overview) {
      const t = ovT(x),
        s = span()
      view = { a: t - s / 2, b: t + s / 2 }
      clampView()
      seek(t)
    } else seek(tOf(x))
  }
  // while playing, derive time from the front video
  if (st.playing && loading === -1 && shown === st.i) {
    const c = chunks[shown]
    const f = Math.min(c.n - 1, Math.floor(front().currentTime * c.fps))
    const frac = Math.min(1, (front().currentTime * c.fps) / c.n)
    st.f = f
    st.t = c.s + frac * (c.e - c.s)
    follow()
  }
  hud()
  draw()
  if (now - lastHash > 500) {
    lastHash = now
    history.replaceState(null, "", `#t=${Math.round(st.t)}`)
  }
  requestAnimationFrame(loop)
}

function hud() {
  const c = chunks[st.i]
  if (!c) return
  const dateDow = FMT.dateDow.format(st.t)
  $("clock").textContent = fmtTime(st.t)
  $("ftag-date").textContent = dateDow
  $("ftag-rate").textContent = `${st.rate}×`
  $("ftag-frame").textContent = `FRAME ${pad(st.f + 1, 3)}/${pad(c.n, 3)}`
  $("ftag-load").textContent =
    loading !== -1
      ? "ACQUIRING"
      : $("ftag-load").textContent === "SIGNAL LOST"
        ? "SIGNAL LOST"
        : ""
  $("state").textContent = st.playing ? "● PLAYING" : "PAUSED"
  $("state").style.color = st.playing ? "var(--red)" : ""
  $("state").style.borderColor = st.playing ? "var(--red)" : ""
  $("t-date").textContent = dateDow
  $("t-time").textContent = fmtTime(st.t)
  $("s-chunk").textContent = c.rel.split("/")[2]
  $("s-index").textContent =
    `${(st.i + 1).toLocaleString()} / ${chunks.length.toLocaleString()}`
  $("s-frame").textContent = `${st.f + 1} / ${c.n}`
  $("s-res").textContent = `${c.w}×${c.h}`
  $("s-codec").textContent = `${c.codec} @ ${+c.fps.toFixed(2)} FPS`
  $("p-rate").textContent = `${st.rate}×`
  const realPerFrame = (c.e - c.s) / c.n / 1000 // seconds of real time per frame
  $("p-real").textContent =
    `${Math.round(BASE_FPS * st.rate * realPerFrame)}× REAL TIME`
}

boot()
