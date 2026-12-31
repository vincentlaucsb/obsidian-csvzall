import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, webcrypto } from "node:crypto";
import { runInNewContext } from "node:vm";

// Exercise the worker and WASM bytes shipped inside the generated Community
// plugin, rather than substituting the current upstream build or a mock engine.
function packagedWorker() {
  const bundle = readFileSync(".mobile-dist/main.js", "utf8");
  const assets = new Map(Array.from(bundle.matchAll(
    /path:"([^"]+)",encoding:"base64",content:"([^"]+)"/gu,
  ), ([, path, content]) => [path, Buffer.from(content, "base64")]));
  const metadata = JSON.parse(assets.get("wasm-viewer/csvzall-wasm-viewer.json").toString());
  const viewer = Array.from(assets).find(([path]) => /^wasm-viewer\/assets\/index-.*\.js$/u.test(path))[1].toString();
  assert.equal(createHash("sha256").update(viewer).digest("hex"), metadata.javascriptSha256);
  assert.equal(metadata.sourceDirty, false);
  assert.ok(viewer.includes("csvzall-csv-options-v1"));
  assert.ok(viewer.includes("csvzall-host-mobile-ui-v1"));
  assert.ok(viewer.includes('id="csv-options-header-warning"'));
  assert.ok(viewer.includes('aria-describedby="csv-options-header-help"'));
  const html = assets.get("wasm-viewer/index.html").toString();
  assert.ok(html.includes(".csv-header-warning"));
  const [, workerPath] = html.match(/<link rel="csvzall-worker" href="\.\/([^"]+)"/u);
  const workerSource = assets.get("wasm-viewer/" + workerPath).toString();
  assert.equal(createHash("sha256").update(workerSource).digest("hex"), metadata.workerSha256);
  let receive;
  let id = 0;
  const pending = new Map();
  const self = {
    location: { href: "blob:app://obsidian.md/worker" },
    addEventListener(type, listener) { if (type === "message") receive = listener; },
    postMessage(message) { pending.get(message.id)(message); pending.delete(message.id); },
  };
  runInNewContext(workerSource, {
    self, location: self.location, process: { versions: { node: "24.0.0" } },
    WorkerGlobalScope: class {}, navigator: { userAgent: "Chrome/140.0.0.0" },
    URL, fetch, console, performance, TextDecoder, TextEncoder, atob,
    WebAssembly, ArrayBuffer, Uint8Array, setTimeout, clearTimeout, crypto: webcrypto,
  });
  const request = (type, payload = {}) => new Promise(resolve => {
    pending.set(++id, resolve);
    receive({ data: { id, type, payload } });
  });
  const check = async (type, payload) => {
    const response = await request(type, payload);
    assert.equal(response.ok, true, response.error);
    return response.result;
  };
  return {
    request, check,
    open: text => check("open", { name: "fixture.csv", buffer: new TextEncoder().encode(text).buffer }),
    async save() {
      const saved = await check("prepareSave");
      await check("finishSave", { saveId: saved.saveId, commit: true });
      return new TextDecoder("utf-8", { ignoreBOM: true }).decode(new Uint8Array(saved.buffer, saved.byteOffset, saved.byteLength));
    },
  };
}

test("packaged Lite worker preserves delimiters, quotes, BOM, newlines and headerless data", async () => {
  const worker = packagedWorker();
  await worker.check("init");
  for (const delimiter of [",", ";", "\t", "|"]) {
    for (const quote of ['"', "'"]) {
      for (const bom of ["", "\ufeff"]) {
        for (const newline of ["\n", "\r\n"]) {
          const text = `${bom}name${delimiter}note${newline}alice${delimiter}${quote}two${delimiter}values${quote}${newline}`;
          const schema = await worker.open(text);
          assert.equal(schema.csvOptions.delimiter, delimiter);
          assert.equal(schema.csvOptions.quote, quote);
          assert.equal(schema.csvOptions.bom, Boolean(bom));
          assert.equal(await worker.save(), text);
          await worker.check("editCell", { rowIndex: 0, column: "name", value: "edited" });
          const headerless = await worker.check("csvOptions", { delimiter, quote, hasHeaders: false });
          assert.equal(headerless.columns.join(","), "A,B");
          assert.equal(headerless.rowCount, 2);
          assert.equal(await worker.save(), text.replace("alice", "edited"));
        }
      }
    }
  }
});

test("packaged Lite worker keeps a short header and lets users name wider columns", async () => {
  const worker = packagedWorker();
  await worker.check("init");
  for (const delimiter of [",", ";", "\t", "|"]) {
    const text = `a${delimiter}b\n1${delimiter}2\n3${delimiter}4${delimiter}EXTRA\n5${delimiter}6\n`;
    const schema = await worker.open(text);
    assert.equal(schema.csvOptions.delimiter, delimiter);
    assert.equal(schema.csvOptions.hasHeaders, true);
    assert.equal(schema.csvOptions.headersDisabledReason, undefined);
    assert.equal(schema.columns.join(","), "a,b,Column 3");
    assert.deepEqual([...schema.generatedColumns], [false, false, true]);
    assert.equal(schema.rowCount, 3);
    assert.equal(await worker.save(), text);
    const headerless = await worker.check("csvOptions", { delimiter, quote: '"', hasHeaders: false });
    assert.equal(headerless.columns.join(","), "A,B,C");
    assert.equal(headerless.rowCount, 4);
    const expected = [["a", "b", ""], ["1", "2", ""], ["3", "4", "EXTRA"], ["5", "6", ""]];
    for (let offset = 0; offset < 4; offset++) {
      assert.equal(JSON.stringify((await worker.check("readRows", { offset, limit: 1 })).rows[0]), JSON.stringify(expected[offset]));
    }
    await worker.check("editCell", { rowIndex: 0, column: "C", value: "c" });
    assert.equal(await worker.save(), text.replace("\n", `${delimiter}c\n`));
    const repaired = await worker.check("csvOptions", { delimiter, quote: '"', hasHeaders: true });
    assert.equal(repaired.csvOptions.hasHeaders, true);
    assert.equal(repaired.csvOptions.headersDisabledReason, undefined);
    assert.equal(repaired.columns.join(","), "a,b,c");
    assert.equal(repaired.rowCount, 3);
  }
  // A comma in the short first record must not override a delimiter inferred
  // from later records. This covers the sparse-header regression found during
  // the desktop review using the actual mobile release payload.
  for (const delimiter of ["\t", ";"]) {
    const text = `name, role\nAlice, admin${delimiter}London\nBob${delimiter}Paris\nCarol${delimiter}Rome\nDan${delimiter}Berlin\n`;
    const schema = await worker.open(text);
    assert.equal(schema.csvOptions.delimiter, delimiter);
    assert.equal(schema.csvOptions.hasHeaders, true);
    assert.deepEqual([...schema.columns], ["name, role", "Column 2"]);
    assert.equal(schema.rowCount, 4);
    assert.equal(await worker.save(), text);
  }
});

test("packaged Lite worker preserves an early edit when indexing discovers another column", async () => {
  const worker = packagedWorker();
  await worker.check("init");
  const text = "id,notes\n" + "1,before\n".repeat(800) + "2,later,extra\n";
  const first = await worker.open(text);
  assert.equal(first.indexComplete, false);
  assert.equal(first.columns.length, 2);
  const column = first.columnIds[1];
  await worker.check("editCell", { rowIndex: 0, column, value: "changed" });
  const full = await worker.check("advanceIndex");
  assert.equal(full.indexComplete, true);
  assert.equal(full.rowCount, 801);
  assert.equal(full.columnIds[1], column);
  assert.deepEqual([...full.generatedColumns], [false, false, true]);
  const page = await worker.check("readRows", { offset: 0, limit: 1 });
  assert.deepEqual([...page.rows[0]], ["1", "changed", ""]);
  assert.equal(await worker.save(), text.replace("before", "changed"));
});
