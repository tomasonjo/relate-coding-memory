// Which knobs change full-text cost? Run against an existing spike store.
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
const require = createRequire(import.meta.url);
const { Database } = require("@relate/relate");
const c = Database.open(process.argv[2]).connect();
const t = (name, q, p = {}) => {
  const ms = [];
  let rows = 0;
  for (let i = 0; i < 8; i++) { const s = performance.now(); rows = c.query(q, p).rows.length; ms.push(performance.now() - s); }
  ms.sort((a, b) => a - b);
  console.log(name.padEnd(46), `p50 ${ms[4].toFixed(1)} ms`.padEnd(16), `rows ${rows}`);
};
const Q = "kalomi terven sorpa";
c.query("CREATE FULLTEXT INDEX memory_title IF NOT EXISTS FOR (m:Memory) ON EACH [m.title]");
c.query("CREATE FULLTEXT INDEX knowledge_stmt IF NOT EXISTS FOR (k:Knowledge) ON EACH [k.title, k.statement]");
t("full index (title+statement+narrative+facts)", "MATCH (m:Memory) SEARCH m IN (FULLTEXT INDEX memory_text FOR $q LIMIT 10) SCORE AS s RETURN m.id, s", { q: Q });
t("procedure form, same index", "CALL db.index.fulltext.queryNodes('memory_text', $q, {limit: 10}) YIELD node, score RETURN node.id, score", { q: Q });
t("title-only index, all memories", "MATCH (m:Memory) SEARCH m IN (FULLTEXT INDEX memory_title FOR $q LIMIT 10) SCORE AS s RETURN m.id, s", { q: Q });
t("title+statement index, Knowledge only", "MATCH (k:Knowledge) SEARCH k IN (FULLTEXT INDEX knowledge_stmt FOR $q LIMIT 10) SCORE AS s RETURN k.id, s", { q: Q });
t("full index, WHERE project", "MATCH (m:Memory) SEARCH m IN (FULLTEXT INDEX memory_text FOR $q WHERE m.project = 'alpha' LIMIT 10) SCORE AS s RETURN m.id, s", { q: Q });
t("full index, outer MATCH restricts by project", "MATCH (m:Memory {project: 'alpha'}) SEARCH m IN (FULLTEXT INDEX memory_text FOR $q LIMIT 10) SCORE AS s RETURN m.id, s", { q: Q });
const ids = Array.from({ length: 50 }, (_, i) => 1 + i * 37);
t("full index, WHERE m.id IN 50 candidates", "MATCH (m:Memory) WHERE m.id IN $ids SEARCH m IN (FULLTEXT INDEX memory_text FOR $q LIMIT 10) SCORE AS s RETURN m.id, s", { q: Q, ids });
t("no index: toLower CONTAINS scan", "MATCH (m:Memory) WHERE toLower(m.narrative) CONTAINS 'kalomi' RETURN m.id LIMIT 10");
t("vector, top 10", "MATCH (m:Memory {id: 5}) WITH m.embedding AS v MATCH (x:Memory) SEARCH x IN (VECTOR INDEX memory_vec FOR v LIMIT 10) SCORE AS s RETURN x.id, s");
t("expand: head via reversed pattern", `MATCH (m:Memory) WHERE m.id IN $ids MATCH (m)-[:TOUCHES]->(f:File)<-[:APPLIES_TO]-(k:Knowledge)
   OPTIONAL MATCH (k)<-[:SUPERSEDES*1..5]-(head:Knowledge {status: 'active'}) RETURN DISTINCT k.id, k.status, head.id LIMIT 50`, { ids: ids.slice(0, 10) });
t("expand: no supersession hop", `MATCH (m:Memory) WHERE m.id IN $ids MATCH (m)-[:TOUCHES]->(f:File)<-[:APPLIES_TO]-(k:Knowledge) RETURN DISTINCT k.id, k.status LIMIT 50`, { ids: ids.slice(0, 10) });
