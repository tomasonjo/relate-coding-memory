// Renders .excalidraw scenes to hand-drawn SVG, for the article: node docs/diagrams/render.mjs [file.excalidraw ...]
//
// Uses roughjs, the library Excalidraw draws with, and embeds the Virgil font
// (SIL Open Font License, from Excalidraw), so the SVG looks like the scene and
// needs nothing installed to display. Handles what excal.py writes: rectangles, ellipses,
// free text and unbound arrows. For anything else, export from Excalidraw itself.
import fs from "node:fs";
import path from "node:path";
import rough from "roughjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const font = fs.readFileSync(path.join(here, "fonts", "Virgil-Regular.woff2")).toString("base64");
const gen = rough.generator();
const PAD = 30;

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function roundedRect(x, y, w, h) {
  const r = Math.min(16, w / 4, h / 4);
  return `M${x + r} ${y} L${x + w - r} ${y} Q${x + w} ${y} ${x + w} ${y + r} L${x + w} ${y + h - r} Q${x + w} ${y + h} ${x + w - r} ${y + h} L${x + r} ${y + h} Q${x} ${y + h} ${x} ${y + h - r} L${x} ${y + r} Q${x} ${y} ${x + r} ${y}`;
}

function paths(drawable) {
  return gen
    .toPaths(drawable)
    .map((p) => `<path d="${p.d.replace(/-?\d+\.\d+/g, (n) => String(Math.round(Number(n) * 10) / 10))}" stroke="${p.stroke}" stroke-width="${p.strokeWidth}" fill="${p.fill ?? "none"}"${drawable.options.strokeLineDash ? ` stroke-dasharray="${drawable.options.strokeLineDash.join(" ")}"` : ""}/>`)
    .join("");
}

function options(el) {
  const o = { seed: el.seed, roughness: el.roughness ?? 1, stroke: el.strokeColor, strokeWidth: el.strokeWidth ?? 2, bowing: 1 };
  if (el.strokeStyle === "dashed") o.strokeLineDash = [10, 8];
  if (el.backgroundColor && el.backgroundColor !== "transparent") Object.assign(o, { fill: el.backgroundColor, fillStyle: "solid" });
  return o;
}

function arrowHead(from, to, o) {
  const angle = Math.atan2(to[1] - from[1], to[0] - from[0]);
  const len = 16;
  const wing = (a) => [to[0] - len * Math.cos(angle + a), to[1] - len * Math.sin(angle + a)];
  return paths(gen.line(...wing(0.45), ...to, o)) + paths(gen.line(...wing(-0.45), ...to, o));
}

function render(scene) {
  const els = scene.elements.filter((e) => !e.isDeleted);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const e of els) {
    const pts = e.type === "arrow" ? e.points.map(([px, py]) => [e.x + px, e.y + py]) : [[e.x, e.y], [e.x + e.width, e.y + e.height]];
    for (const [px, py] of pts) {
      minX = Math.min(minX, px); minY = Math.min(minY, py); maxX = Math.max(maxX, px); maxY = Math.max(maxY, py);
    }
  }
  const W = Math.ceil(maxX - minX + 2 * PAD), H = Math.ceil(maxY - minY + 2 * PAD);
  const out = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${minX - PAD} ${minY - PAD} ${W} ${H}" width="${W}" height="${H}">`,
    `<style>@font-face{font-family:"Virgil";src:url(data:font/woff2;base64,${font}) format("woff2");}text{font-family:"Virgil",cursive;white-space:pre}</style>`,
    `<rect x="${minX - PAD}" y="${minY - PAD}" width="${W}" height="${H}" fill="#ffffff"/>`,
  ];
  // Shapes first, then arrows, then text on top, as Excalidraw stacks a scene drawn in this order.
  for (const e of els.filter((x) => x.type === "rectangle" || x.type === "ellipse")) {
    out.push(paths(e.type === "ellipse" ? gen.ellipse(e.x + e.width / 2, e.y + e.height / 2, e.width, e.height, options(e)) : gen.path(roundedRect(e.x, e.y, e.width, e.height), options(e))));
  }
  for (const e of els.filter((x) => x.type === "arrow")) {
    const pts = e.points.map(([px, py]) => [e.x + px, e.y + py]);
    const o = { ...options(e), fill: undefined };
    out.push(paths(gen.linearPath(pts, o)));
    const headOpts = { ...o, strokeLineDash: undefined };
    if (e.endArrowhead) out.push(arrowHead(pts.at(-2), pts.at(-1), headOpts));
    if (e.startArrowhead) out.push(arrowHead(pts[1], pts[0], headOpts));
  }
  for (const e of els.filter((x) => x.type === "text")) {
    const anchor = e.textAlign === "center" ? "middle" : e.textAlign === "right" ? "end" : "start";
    const x = e.textAlign === "center" ? e.x + e.width / 2 : e.textAlign === "right" ? e.x + e.width : e.x;
    e.text.split("\n").forEach((line, i) => {
      const y = e.y + e.fontSize * (0.95 + 1.25 * i);
      out.push(`<text x="${x}" y="${y}" font-size="${e.fontSize}" fill="${e.strokeColor}" text-anchor="${anchor}">${esc(line)}</text>`);
    });
  }
  out.push("</svg>");
  return out.join("\n");
}

const files = process.argv.slice(2).length ? process.argv.slice(2) : fs.readdirSync(here).filter((f) => f.endsWith(".excalidraw")).map((f) => path.join(here, f));
for (const file of files) {
  const svg = render(JSON.parse(fs.readFileSync(file, "utf8")));
  const out = file.replace(/\.excalidraw$/, ".svg");
  fs.writeFileSync(out, svg);
  console.log(`${path.basename(out)}  ${(svg.length / 1024).toFixed(0)} KB`);
}
