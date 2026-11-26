import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const relate = require("@relate/relate");
const { Database } = relate;
console.log("exports:", Object.keys(relate).join(", "));
const db = Database.open(":memory:");
const c = db.connect();
c.query("CREATE CONSTRAINT mem_id IF NOT EXISTS FOR (m:Memory) REQUIRE m.id IS UNIQUE");
c.query("CREATE FULLTEXT INDEX mem_text IF NOT EXISTS FOR (m:Memory) ON EACH [m.title, m.narrative]");
c.query("CREATE VECTOR INDEX mem_vec IF NOT EXISTS FOR (m:Memory) ON (m.embedding) WITH [m.project, m.status] OPTIONS {indexConfig: {`vector.dimensions`: 4, `vector.similarity_function`: 'cosine'}}");
const vec = (a) => new relate.CypherVector ? null : null;
console.log("CypherVector:", typeof relate.CypherVector, relate.CypherVector?.length);
let r = c.query("UNWIND $rows AS row CREATE (m:Memory:Knowledge) SET m = row", { rows: [
  { id: 1, title: "Use pnpm for installs", narrative: "The team decided to use pnpm instead of npm", project: "p", status: "active", embedding: [1, 0, 0, 0] },
  { id: 2, title: "Auth session tokens rotate", narrative: "Session tokens rotate hourly in the auth module", project: "p", status: "superseded", embedding: [0, 1, 0, 0] },
]});
console.log("stats:", r.stats.nodes_created, "elapsed", r.consume().elapsedMs);
r = c.query("MATCH (m:Memory) SEARCH m IN (FULLTEXT INDEX mem_text FOR $q LIMIT 5) SCORE AS s RETURN m.id AS id, s", { q: "pnpm installs" });
console.log("fts:", JSON.stringify(r.rows));
try {
  r = c.query("MATCH (m:Memory) SEARCH m IN (VECTOR INDEX mem_vec FOR $v WHERE m.status = 'active' LIMIT 5) SCORE AS s RETURN m.id AS id, s", { v: [0.9, 0.1, 0, 0] });
  console.log("vec(list param):", JSON.stringify(r.rows));
} catch (e) { console.log("vec(list param) error:", e.message); }
r = c.query("MATCH (m:Memory {id: 1}) RETURN m.embedding AS e, m");
console.log("embedding back as:", r.rows[0].e?.constructor?.name, JSON.stringify(r.rows[0].e).slice(0, 80));
c.begin(); c.query("MATCH (a:Memory {id:1}),(b:Memory {id:2}) CREATE (a)-[:SUPERSEDES {at: datetime()}]->(b)"); console.log("commit:", c.commit());
r = c.query("MATCH (a)-[x:SUPERSEDES]->(b) RETURN a.id AS a, b.id AS b, x.at AS at");
console.log("edge:", r.rows[0].a, r.rows[0].b, r.rows[0].at?.constructor?.name, String(r.rows[0].at));
console.log("OK on", process.versions.bun ? "bun " + process.versions.bun : "node " + process.version);
