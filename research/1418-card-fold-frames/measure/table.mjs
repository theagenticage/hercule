import { readFileSync } from "node:fs";
const runs = process.argv.slice(2);
const r = (v) => (Number.isNaN(v) ? "-" : v.toFixed(1));
for (const run of runs) {
  const d = JSON.parse(readFileSync(`runs/${run}.sum.json`));
  const raw = JSON.parse(readFileSync(`runs/${run}.json`));
  console.log(`\n### ${run}  load(start) ${d.load}  cardH ${d.info.cardHeight} rows ${d.info.cardRows} transcript events ${d.info.transcriptRows} dom ${d.info.domNodesInTranscript}`);
  console.log("fold | dropped(20 tr) dropped(rev) longest gap | S+L med/worst/>2ms/n | paint med/worst | raster worst | draw(compositor) med/worst | main-thread frame med/worst | end-frame S+L worst | click S+L med/worst/>2/n | rev S+L worst/>2/n");
  let n = 0, o = 0, w = 0, cn = 0, co = 0, cw = 0, drop = 0, dr = 0, rn = 0, ro = 0, rw = 0;
  for (const [f, s] of Object.entries(d.result)) {
    console.log(`${f} | ${s.dropped} ${s.droppedRev} ${r(s.longestGap)} | ${r(s.fold.median)}/${r(s.fold.worst)}/${s.fold.over2}/${s.fold.n} | ${r(s.foldPaint.median)}/${r(s.foldPaint.worst)} | ${r(s.foldRaster.worst)} | ${r(s.foldDraw.median)}/${r(s.foldDraw.worst)} | ${r(s.foldMain.median)}/${r(s.foldMain.worst)} | ${r(s.end.worst)} | ${r(s.click.median)}/${r(s.click.worst)}/${s.click.over2}/${s.click.n} | ${r(s.rev.worst)}/${s.rev.over2}/${s.rev.n}`);
    n += s.fold.n; o += s.fold.over2; w = Math.max(w, s.fold.worst); cn += s.click.n; co += s.click.over2; cw = Math.max(cw, s.click.worst); drop += s.dropped; dr += s.droppedRev; rn += s.rev.n; ro += s.rev.over2; rw = Math.max(rw, s.rev.worst);
  }
  const med = (k) => { const a = Object.values(d.result).map((s) => s[k].median).sort((x, y) => x - y); return `${r(a[0])}..${r(a.at(-1))}`; };
  console.log(`ALL | ${drop} ${dr} | S+L fold ${n} frames, ${o} over 2ms, worst ${r(w)}, medians ${med("fold")} | draw medians ${med("foldDraw")} | click ${cn} frames ${co} over 2 worst ${r(cw)} medians ${med("click")} | rev ${rn} frames ${ro} over 2 worst ${r(rw)}`);
}
