import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import manifest from "../package/plugin.json" with { type: "json" };
import { loadSchemas } from "./schemas.mjs";

const [hostArg, repository, planValidator] = process.argv.slice(2);
if (!hostArg) throw new Error("请指定 PanoOne 源码目录");
const host = resolve(hostArg);
const load = file => import(pathToFileURL(join(host, "service-runtime/plugins", file)).href);
const { PluginInstaller, parseSource } = await load("plugin-installer.js");
const { PluginHost } = await load("plugin-host.js");
const { KERNEL_VERSION } = await load("versions.js");
const { readPluginPackage, sha256File } = await load("plugin-package.js");
const schemas = await loadSchemas(host);
const { id, version, displayName, description } = manifest;
assert.equal(id, "pano-study.baidu-streetview");
assert.equal(manifest.publisher, "pano-study");
assert.deepEqual(manifest.activation, ["onSource:baidu"]);
const archive = resolve("dist", `${id}-${version}-any.panoplugin`);
const archiveHash = await sha256File(archive);
assert.equal((await readFile(archive + ".sha256", "utf8")).trim(), archiveHash + "  " + basename(archive));
await mkdir(".integration", { recursive: true });
const stateDir = await mkdtemp(resolve(".integration", "install-"));
const installer = new PluginInstaller({ dir: stateDir });
const pending = await installer.request(archive);
assert.equal(pending.state, "pending");
assert.equal(pending.plugin.id, id);
assert.equal(pending.plugin.publisher, manifest.publisher);
assert.equal(pending.plugin.version, version);
assert.equal(pending.archiveHash, archiveHash);
assert.deepEqual(pending.warning.permissions, [
  { permission: "network.hosts", value: ["mapsv0.bdimg.com"], highRisk: false },
  { permission: "filesystem", value: "scoped", highRisk: false },
]);
const installed = await installer.accept(pending.id, { decidedBy: "isolated-installation-test" });
assert.equal(installed.state, "installed");
const dir = installer.packageDir(id, version);
const { packageHash, manifest: packaged } = await readPluginPackage(dir);
assert.equal(packageHash, pending.packageHash);
assert.equal(packageHash, await sha256File(resolve("dist/package/plugin.json")));
assert.deepEqual({ ...packaged, files: {} }, manifest);
assert.equal(Object.keys(packaged.files).filter(file => file.startsWith("LICENSE-")).length, 8);
const pluginHost = new PluginHost({ stateDir, kernelVersion: KERNEL_VERSION,
  runtimes: { node: process.execPath }, validateMessages: schemas.message });
pluginHost.add({ id, version, dir, runtime: packaged.runtime, permissions: packaged.permissions, config: {} });
async function call(method, params) {
  const result = await pluginHost.call(id, method, { namespace: "baidu", ...params }, { timeoutMs: 15000 });
  schemas.result(method, result);
  return result;
}
try {
  await pluginHost.start(id);
  assert.equal(pluginHost.supervisor(id).initializeResult.protocolVersion, "1.0");
  const parsed = await call("source.parseIds", { text: "# SVID\n\ninvalid!" });
  assert.deepEqual(parsed.ids, []);
  assert.equal(parsed.invalid[0].line, 3);
  const lookup = await call("source.lookup", { ids: ["invalid!"] });
  assert.deepEqual(lookup, { records: [], missing: [{ id: "invalid!", reason: "invalid_id" }] });
  const region = { type: "Polygon", coordinates: [[[0, 0], [0, 0.0001], [0.0001, 0.0001], [0.0001, 0], [0, 0]]] };
  const { estimate } = await call("source.estimate", { region, settings: {} });
  assert.equal(estimate.requests, 1);
  const resolvePlan = acquireSettings => call("source.resolve", { assets: [{ kind: "image" }], acquireSettings });
  for (const [settings, zoom] of [
    [{}, 3],
    [{ plugin: {} }, 3],
    [{ zoom: 2, plugin: { zoom: 4 } }, 4],
    [{ plugin: { zoom: 2 } }, 2],
    [{ plugin: { zoom: 3 } }, 3],
    [{ plugin: { zoom: 4 } }, 4],
    [{ zoom: 4, plugin: { zoom: 2 } }, 2],
    [{ zoom: 2 }, 2],
    [{ zoom: 4 }, 4],
  ]) {
    const { templates: [plan] } = await resolvePlan(settings);
    assert.equal(plan.asset.kind, "image/equirect");
    assert.equal(plan.fetch.strategy, "tiles");
    assert.equal(plan.fetch.urlTemplate, "https://mapsv0.bdimg.com/?qt=pdata&sid={record.id}&pos={y}_{x}&z={var.zoom}&from=PC");
    assert.deepEqual(plan.fetch.headers, { Referer: "https://maps.baidu.com/" });
    assert.equal(plan.fetch.exactTileSize, true);
    assert.equal(plan.fetch.missingTile, "fail");
    assert.equal(plan.fetch.tileWidth, 512);
    assert.equal(plan.fetch.tileHeight, 512);
    assert.equal(plan.output.vars.zoom, String(zoom), JSON.stringify(settings));
    assert.equal(Number(plan.fetch.cols), 2 ** (zoom - 1));
    assert.equal(Number(plan.fetch.rows), 2 ** (zoom - 2));
    assert.equal(plan.postprocess.find(step => step.op === "embed").creator, "Baidu");
    if (planValidator) {
      execFileSync(resolve(planValidator), ["validate-transfer-plan", "-"], {
        input: JSON.stringify(plan), timeout: 10000, windowsHide: true,
        env: { ...process.env, PANOON_DIAGNOSTICS_DIR: join(stateDir, "diagnostics") },
      });
    }
  }
  await assert.rejects(resolvePlan({ zoom: 5 }), { category: "invalid_data" });
  await assert.rejects(resolvePlan({ zoom: 2, plugin: { zoom: 5 } }), { category: "invalid_data" });
} finally {
  await pluginHost.stopAll();
}
await installer.uninstall(id, version);
assert.deepEqual(await installer.list(), []);
console.log(JSON.stringify({ id, version, archiveHash, packageHash }));
if (repository) {
  const source = parseSource("github:" + repository);
  assert.equal(source.kind, "github");
  assert.equal(source.tag, null);
  console.log(JSON.stringify({ id, repository, version, category: "source", name: displayName, description, packageHash }, null, 2));
}
