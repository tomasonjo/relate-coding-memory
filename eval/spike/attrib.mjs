// Where does the memory go? Build 10k nodes per variant, then cold-open each in a fresh process.
//   node attrib.mjs build <dir> <variant>     node attrib.mjs open <dir>
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { Database, CypherVector } = require("@relate/relate");
const [mode, dir, variant] = process.argv.slice(2);
const N = 10000, DIM = 384;
const rss = () => Math.round(process.memoryUsage().rss / 1048576);
if (mode === "open") {
  const base = rss();
  const t = performance.now();
  const c = Database.open(dir).connect();
  const ms = performance.now() - t;
  const r = c.query("MATCH (m:M) RETURN count(m) AS n, valueType(head(collect(m.embedding))) AS t");
  console.log(JSON.stringify({ dir: dir.split("/").pop(), n: Number(r.rows[0].n), type: r.rows[0].t, open_ms: Math.round(ms), rss_mb: rss(), rss_before_open_mb: base }));
} else {
  let seed = 1;
  const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  const word = () => "w" + Math.floor(Math.pow(rand(), 3) * 8000).toString(36);
  const text = (n) => Array.from({ length: n }, word).join(" ");
  const db = Database.open(dir);
  const c = db.connect();
  const has = (s) => variant.split("+").includes(s);
  if (has("fts")) c.query("CREATE FULLTEXT INDEX m_text FOR (m:M) ON EACH [m.title, m.narrative]");
  if (has("vidx")) c.query(`CREATE VECTOR INDEX m_vec FOR (m:M) ON (m.embedding) OPTIONS {indexConfig: {\`vector.dimensions\`: ${DIM}, \`vector.similarity_function\`: 'cosine'}}`);
  for (let s = 0; s < N; s += 1000) {
    const rows = [];
    for (let i = s; i < s + 1000; i++) {
      const row = { id: i };
      if (has("text")) { row.title = text(8); row.narrative = text(135); }
      if (has("f32")) row.embedding = new CypherVector("FLOAT32", Array.from({ length: DIM }, () => Math.fround(rand() - 0.5)));
      if (has("i8")) row.embedding = new CypherVector("INTEGER8", Array.from({ length: DIM }, () => Math.floor(rand() * 255) - 127));
      if (has("b64")) row.embedding_b64 = Buffer.from(new Float32Array(Array.from({ length: DIM }, () => rand() - 0.5)).buffer).toString("base64");
      if (has("list")) row.embedding = Array.from({ length: DIM }, () => rand() - 0.5);
      rows.push(row);
    }
    c.query("UNWIND $rows AS row CREATE (m:M) SET m = row", { rows });
  }
  if (has("ckpt")) db.checkpoint();
  process.exit(0); // no close(): exit releases the lock
}
