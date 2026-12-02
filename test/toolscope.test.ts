import assert from "node:assert/strict";
import { test } from "node:test";
import { commandsNamedIn, errorNamedIn, errorWasPrinted, runsCommandOf } from "../src/core/toolscope.ts";

test("an item is tied to the commands it names among those the session ran", () => {
  const ran = ["cd /work/shop && pnpm test src/orders 2>&1 | tail -20", "docker compose up -d db && pnpm test src/orders", "pytest", "node --test --experimental-strip-types test/slug.test.ts"];
  assert.deepEqual(commandsNamedIn("Run the order tests with: docker compose up -d db && pnpm test src/orders", ran), ["pnpm test", "pnpm test src/orders", "docker compose", "docker compose up"]);
  // A program's bare name counts only when that is all the command was.
  assert.deepEqual(commandsNamedIn("pytest must be run from the repository root.", ran), ["pytest"]);
  assert.deepEqual(commandsNamedIn("The project needs Node 22.6 or newer.", ran), []);
  assert.deepEqual(commandsNamedIn("Run one file with `node --test --experimental-strip-types test/slug.test.ts`.", ran), ["node --test", "node --test --experimental-strip-types"]);
  // Part of a longer word is not the command, and a command the session never ran is not guessed.
  assert.deepEqual(commandsNamedIn("The pnpm testing guide says to use make deploy.", ran), []);
  assert.deepEqual(commandsNamedIn("", ran), []);
});

test("an item is tied to the error it quotes from what a failed call printed", () => {
  const refused = "Error: connect ECONNREFUSED 127.0.0.1:5433\n    at TCPConnectWrap.afterConnect\n  DATABASE_URL=postgres://shop:s3cr3t-pw-81x@localhost:5433/shop_test\n 1 failed";
  assert.equal(errorNamedIn("When pnpm test fails with connect ECONNREFUSED 127.0.0.1:5433, start the database container.", [refused]), "connect ECONNREFUSED 127.0.0.1:5433");
  const missing = 'psql "$DATABASE_URL" -f db/migrations/0007.sql\npsql: error: connection to server on socket "/tmp/.s.PGSQL.5432" failed: FATAL:  database "shop_dev" does not exist\nmake: *** [migrate] Error 2';
  assert.equal(errorNamedIn(`If make migrate fails with 'database "shop_dev" does not exist', run make db-create first.`, [missing]), 'database "shop_dev" does not exist');
  assert.equal(errorNamedIn("npm test fails with 'jest: command not found' because jest is not installed.", ["> shop@1.0.0 test\n> jest test/slug.test.ts\n\nsh: jest: command not found"]), "jest: command not found");
  // Words any failure could hold are not an error's name, and neither is a text that quotes nothing.
  assert.equal(errorNamedIn("On a machine where the dev database does not exist yet, run make db-create.", [missing]), undefined);
  assert.equal(errorNamedIn("The cart total is kept in cents.", [refused]), undefined);
  assert.equal(errorNamedIn("anything", []), undefined);
  // A path is never part of the name, and a line that looks like a secret is never used.
  assert.equal(errorNamedIn("The open of /tmp/.s.PGSQL.5432 failed: FATAL: database shop_dev missing", [missing]), 'failed: FATAL: database "shop_dev"');
  assert.equal(errorNamedIn(`It printed password = "hunter2-hunter2" rejected by server 5433`, [`password = "hunter2-hunter2" rejected by server 5433`]), undefined);
});

test("an error name from the model is kept only when a call really printed it", () => {
  const outputs = ["ok", "sh:  jest: Command not found"];
  assert.equal(errorWasPrinted("jest: command not found", outputs), true);
  assert.equal(errorWasPrinted("ENOSPC: no space left on device", outputs), false);
  assert.equal(errorWasPrinted("jest", outputs), false, "too short to tell one failure from another");
});

test("a shell line runs a procedure only when the statement gives that command", () => {
  const tests = "Run the shop test suite from the project root with: SHOP_ENV=test npm test";
  assert.equal(runsCommandOf(tests, "npm test"), true);
  assert.equal(runsCommandOf(tests, "cd web && CI=1 npm test -- test/cart.test.js 2>&1 | tail -5"), true);
  assert.equal(runsCommandOf(tests, "npm run build"), false);
  // Another script of the same runner is another command; another file handed to the same one is not.
  const unit = "Run the suite with: SHOP_ENV=test npm run test:unit";
  assert.equal(runsCommandOf(unit, "npm run test:unit"), true);
  assert.equal(runsCommandOf(unit, "npm run build"), false);
  assert.equal(runsCommandOf(unit, "npm test"), false);
  assert.equal(runsCommandOf("Run one test file with: node --test test/cart.test.js", "node --test test/upload.test.js"), true);
  assert.equal(runsCommandOf("Start the database with `docker compose up -d db`.", "docker compose up -d db"), true);
  assert.equal(runsCommandOf("Start the database with `docker compose up -d db`.", "docker compose down"), false);
  assert.equal(runsCommandOf("Run the tests with pytest.", "pytest tests/unit -k cart"), true);
  // Commands that only look around run nobody's procedure.
  assert.equal(runsCommandOf("Show the scripts with: cat package.json", "cat package.json"), false);
});
