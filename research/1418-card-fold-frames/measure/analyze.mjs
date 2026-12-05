import { readFileSync, writeFileSync } from "node:fs";
const [file, outFile] = process.argv.slice(2);
const d = JSON.parse(readFileSync(file, "utf8"));
const FOLD_MS = 200;
const median = (a) => (a.length === 0 ? NaN : [...a].sort((x, y) => x - y)[Math.floor((a.length - 1) / 2)]);
const max = (a) => (a.length === 0 ? NaN : Math.max(...a));
// Length of the union of intervals [ts, ts+dur] in microseconds, clipped to [from, to).
function union(events, from, to) {
  const iv = events.filter((e) => e.ts >= from && e.ts < to).map((e) => [e.ts, e.ts + e.dur]).sort((a, b) => a[0] - b[0]);
  let total = 0, cur = null;
  for (const [s, e] of iv) {
    if (cur === null || s > cur[1]) { if (cur) total += cur[1] - cur[0]; cur = [s, e]; }
    else cur[1] = Math.max(cur[1], e);
  }
  if (cur) total += cur[1] - cur[0];
  return total / 1000;
}
const result = {};
for (const [fold, f] of Object.entries(d.folds)) {
  const ev = f.events;
  const rendererPid = ev.find((e) => e.name === "BeginMainThreadFrame").pid;
  const bm = ev.filter((e) => e.name === "BeginMainThreadFrame").map((e) => e.ts).sort((a, b) => a - b);
  const x = (names, pid) => ev.filter((e) => names.includes(e.name) && e.ph === "X" && (pid === undefined || e.pid === pid));
  const styleLayout = x(["UpdateLayoutTree", "Layout"], rendererPid);
  const paint = x(["PrePaint", "Paint", "Layerize", "Commit"], rendererPid);
  const raster = x(["RasterTask"], rendererPid);
  const draw = x(["Display::DrawAndSwap"]);
  const mainFrame = x(["ProxyMain::BeginMainFrame"], rendererPid);
  const stamp = new Map();
  for (const e of ev) if (e.name === "TimeStamp" && e.a && f.marks.some((m) => m.id === e.a.message)) stamp.set(e.a.message, e.ts);
  const frameAt = (k) => [bm[k], bm[k + 1] ?? bm[k] + 16700];
  const measureFrame = (k) => {
    const [from, to] = frameAt(k);
    return {
      sl: union(styleLayout, from, to),
      paint: union(paint, from, to),
      raster: raster.filter((e) => e.ts >= from && e.ts < to).reduce((s, e) => s + e.dur, 0) / 1000,
      draw: draw.filter((e) => e.ts >= from && e.ts < to).reduce((s, e) => s + e.dur, 0) / 1000,
      main: mainFrame.filter((e) => e.ts >= from && e.ts < to).reduce((s, e) => s + e.dur, 0) / 1000,
    };
  };
  const firstAfter = (t) => bm.findIndex((b) => b > t);
  const clickFrames = [], foldFrames = [], endFrames = [], revFrames = [];
  const gaps = [];
  let dropped = 0, droppedRev = 0;
  const rafGaps = (t0, t1, isRev) => {
    const r = f.raf.filter((t) => t >= t0 && t <= t1);
    let longest = 0;
    for (let i = 1; i < r.length; i++) {
      const g = r[i] - r[i - 1];
      gaps.push(g); longest = Math.max(longest, g);
      const missed = Math.max(0, Math.round(g / 16.67) - 1);
      if (isRev) droppedRev += missed; else dropped += missed;
    }
    return longest;
  };
  const longestGaps = [];
  const marks = f.marks;
  for (const m of marks) {
    const t = stamp.get(m.id);
    if (t === undefined) continue;
    const isRev = m.id.startsWith("rev-");
    if (isRev && m.id.endsWith("-a")) {
      const bt = stamp.get(m.id.replace("-a", "-b"));
      const k0 = firstAfter(t), k1 = firstAfter(bt);
      clickFrames.push(measureFrame(k0));
      clickFrames.push(measureFrame(k1));
      const endTs = bt + FOLD_MS * 1000;
      for (let k = k0 + 1; bm[k] < endTs; k++) if (k !== k1) revFrames.push(measureFrame(k));
      const a = marks.find((q) => q.id === m.id), b = marks.find((q) => q.id === m.id.replace("-a", "-b"));
      longestGaps.push(rafGaps(a.t, b.t + FOLD_MS + 50, true));
      continue;
    }
    if (isRev) continue;
    const k0 = firstAfter(t);
    clickFrames.push(measureFrame(k0));
    const endTs = t + FOLD_MS * 1000;
    let last;
    for (let k = k0 + 1; bm[k] < endTs; k++) { foldFrames.push(measureFrame(k)); last = k; }
    if (last !== undefined) endFrames.push(measureFrame(last));
    longestGaps.push(rafGaps(m.t, m.t + FOLD_MS + 50, false));
  }
  const stat = (frames, key) => ({
    median: median(frames.map((q) => q[key])), worst: max(frames.map((q) => q[key])),
    over2: frames.filter((q) => q[key] > 2).length, n: frames.length,
  });
  // The click frames of the open/close presses only (not the reversal's), for the click row.
  result[fold] = {
    fold: stat(foldFrames, "sl"), foldPaint: stat(foldFrames, "paint"), foldRaster: stat(foldFrames, "raster"), foldDraw: stat(foldFrames, "draw"), foldMain: stat(foldFrames, "main"),
    end: stat(endFrames, "sl"),
    click: stat(clickFrames, "sl"), clickPaint: stat(clickFrames, "paint"), clickMain: stat(clickFrames, "main"), clickDraw: stat(clickFrames, "draw"),
    rev: stat(revFrames, "sl"), revPaint: stat(revFrames, "paint"), revDraw: stat(revFrames, "draw"),
    dropped, droppedRev, longestGap: max(longestGaps), medianGap: median(gaps),
    transitions: marks.filter((m) => !m.id.startsWith("rev-")).length,
  };
}
writeFileSync(outFile, JSON.stringify({ label: d.label, placement: d.placement, motion: d.motion, load: d.load, info: d.info, result }, null, 1));
const r = (v) => (Number.isNaN(v) ? "-" : v.toFixed(2));
for (const [fold, s] of Object.entries(result)) {
  console.log(`${d.label}/${d.placement}/${d.motion} ${fold}: transitions ${s.transitions} dropped ${s.dropped} (rev ${s.droppedRev}) longest gap ${r(s.longestGap)} med gap ${r(s.medianGap)}`);
  console.log(`  fold S+L med ${r(s.fold.median)} worst ${r(s.fold.worst)} >2ms ${s.fold.over2}/${s.fold.n} | paint med ${r(s.foldPaint.median)} worst ${r(s.foldPaint.worst)} | raster med ${r(s.foldRaster.median)} worst ${r(s.foldRaster.worst)} | draw med ${r(s.foldDraw.median)} worst ${r(s.foldDraw.worst)} | main med ${r(s.foldMain.median)} worst ${r(s.foldMain.worst)}`);
  console.log(`  end-frame S+L worst ${r(s.end.worst)} | click S+L med ${r(s.click.median)} worst ${r(s.click.worst)} >2ms ${s.click.over2}/${s.click.n} main worst ${r(s.clickMain.worst)} | rev S+L med ${r(s.rev.median)} worst ${r(s.rev.worst)} >2ms ${s.rev.over2}/${s.rev.n}`);
}
