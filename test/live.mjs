import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadSchemas } from "./schemas.mjs";

const [hostPath, samplePath, workerPath] = process.argv.slice(2);
if (!hostPath || !samplePath) throw new Error("需要指定宿主仓库和旧百度项目的目录");
const host = resolve(hostPath);
const schemas = await loadSchemas(host);
const load = name => import(pathToFileURL(join(host, "service-runtime", "plugins", name)).href);
const { PluginInstaller } = await load("plugin-installer.js");
const { PluginService } = await load("plugin-service.js");
const { openDiscoveryCheckpoint } = await load("discovery-checkpoint.js");
const { default: manifest } = await import("../package/plugin.json", { with: { type: "json" } });
const archive = resolve("dist", `${manifest.id}-${manifest.version}-any.panoplugin`);
const scratch = resolve(".integration");
await mkdir(scratch, { recursive: true });
const stateDir = await mkdtemp(join(scratch, "live-"));
const installer = new PluginInstaller({ dir: stateDir });
const pending = await installer.request(archive);
assert.equal(pending.state, "pending");
assert.equal(pending.plugin.id, manifest.id);
await installer.accept(pending.id, { decidedBy: "isolated-installation-test" });
const service = new PluginService({ installer, stateDir, runtimes: { node: process.execPath },
  log(level, event, fields) { if (level === "error" || level === "warn") console.error(event, fields); } });
const old = JSON.parse(await readFile(join(samplePath, "session.json"), "utf8"));
const reference = JSON.parse(await readFile(join(samplePath, old.rawRevisions[0].directory, "images.json"), "utf8"));
const current = reference.find(record => record.capture_type === "current");
const region = old.batches[0].source.regionGeometry;
const settings = { samplingIntervalMeters: 100, includeHistory: true };
const signal = AbortSignal.timeout(180_000);
const checkSource = ({ provider, identity }) => {
  assert.equal(provider, "baidu");
  assert.equal(identity.namespace, "baidu");
  assert.equal(identity.plugin, manifest.id);
  assert.equal(identity.sha256, pending.packageHash);
};
async function discover(records, complete) {
  let checkpoint;
  try {
    const result = await service.discover("baidu", { region, settings }, {
      signal, timeoutMs: 180_000, network: { mode: "direct" }, onSource: checkSource,
      checkpointFor(identity) {
        checkpoint = openDiscoveryCheckpoint(stateDir, identity, { workspaceDir: stateDir }, { region, settings });
        return checkpoint;
      },
      onRecords: batch => records.push(...batch.records),
    });
    schemas.result("source.discover", result);
    records.forEach(schemas.record);
    assert.equal(result.summary.records, records.length);
    assert.equal(result.summary.completeness, "complete");
    const page = checkpoint.list({});
    assert.equal(page.entries.length, 1);
    assert.deepEqual(page.entries[0].images, records);
  } finally {
    checkpoint?.close(complete);
  }
}
try {
  await service.start();
  await service.setEnabled(manifest.id, true);
  assert((await service.listSources()).some(({ namespace }) => namespace === "baidu"));
  const parsed = await service.parseIds("baidu", [current.id, current.id, "# note", "invalid!"].join("\n"), { signal });
  assert.deepEqual(parsed.ids, [current.id]);
  assert.equal(parsed.duplicates, 1);
  assert.equal(parsed.invalid.length, 1);
  const prediction = await service.estimate("baidu", { region, settings }, { signal });
  assert.equal(prediction.estimate.requests, 1);
  const found = [];
  await discover(found, false);
  assert.equal(new Set(found.map(image => image.id)).size, found.length);
  for (const saved of reference) {
    const actual = found.find(image => image.id === saved.id);
    assert(actual, `实时查询结果缺少旧项目中的 ${saved.id}`);
    assert(Math.abs(actual.longitude - saved.longitude) < 0.00002);
    assert(Math.abs(actual.latitude - saved.latitude) < 0.00002);
    assert.equal(actual.current_pano_id, saved.current_pano_id);
    assert.equal(actual.capture_type, saved.capture_type);
    assert.deepEqual(actual.date, saved.date);
  }
  const records = [];
  const lookup = await service.lookup("baidu", [current.id], { signal, forAcquisition: true, network: { mode: "direct" },
    onSource: checkSource, onRecords: batch => records.push(...batch.records) });
  assert.deepEqual(lookup.missing, []);
  schemas.result("source.lookup", { records, missing: lookup.missing });
  const proxy = process.env.PANOONE_BAIDU_TEST_PROXY;
  if (proxy) {
    const throughProxy = [];
    const routed = await service.lookup("baidu", [current.id], { signal, network: { mode: "manual", url: proxy },
      onSource: checkSource, onRecords: batch => throughProxy.push(...batch.records) });
    assert.deepEqual(routed.missing, []);
    assert.deepEqual(throughProxy, records);
  }
  assert.equal(records[0].id, current.id);
  for (const zoom of [2, 3, 4]) {
    const settings = { plugin: { zoom }, namingTemplate: "{source_id}_z{zoom}.jpg", resizeWidth: 0, resizeHeight: 0 };
    const { source, templates } = await service.resolveAcquisition("baidu", { assets: [{ kind: "image" }], acquireSettings: settings }, { signal });
    schemas.result("source.resolve", { templates });
    assert.deepEqual(source.allowedHosts, ["mapsv0.bdimg.com"]);
    assert.equal(templates[0].output.vars.zoom, String(zoom));
    assert.equal(templates[0].fetch.headers.Referer, "https://maps.baidu.com/");
    if (!workerPath) continue;
    const outputDir = join(stateDir, "images");
    await mkdir(outputDir, { recursive: true });
    const run = () => JSON.parse(execFileSync(resolve(workerPath), ["execute-plan"], { encoding: "utf8", timeout: 120_000,
      input: JSON.stringify({ plan: JSON.stringify(templates[0]), source: "baidu", recordKey: "baidu:" + current.id,
        record: records[0], settings, allowedHosts: source.allowedHosts, network: { mode: "direct" },
        outputDir, requestTimeoutSecs: 20, maxResponseBytes: 16 * 1024 * 1024 }) }));
    const download = run();
    assert.equal(download.outcome, "success", JSON.stringify(download));
    assert.equal(Number(download.manifestRow.width), 512 * 2 ** (zoom - 1));
    assert.equal(Number(download.manifestRow.height), 512 * 2 ** (zoom - 2));
    const path = join(outputDir, download.manifestRow.filename);
    const before = await stat(path);
    assert.equal(run().manifestRow.status, "exists");
    assert.equal((await stat(path)).mtimeMs, before.mtimeMs);
  }
  const mixed = await service.resolveAcquisition("baidu", {
    assets: [{ kind: "image" }], acquireSettings: { zoom: 2, plugin: { zoom: 4 } },
  }, { signal });
  assert.equal(mixed.templates[0].output.vars.zoom, "4");
  await service.setEnabled(manifest.id, false);
  assert(!(await service.listSources()).some(({ namespace }) => namespace === "baidu"));
  await service.setEnabled(manifest.id, true);
  assert((await service.listSources()).some(({ namespace }) => namespace === "baidu"));
  const restored = [];
  await discover(restored, true);
  assert.deepEqual(restored, found);
  console.log(JSON.stringify({ stateDir, samples: prediction.estimate.requests, images: found.length,
    restoredRecords: restored.length, verifiedDownloads: workerPath ? 3 : 0, verifiedProxy: Boolean(proxy) }));
} finally {
  await service.shutdown();
}
