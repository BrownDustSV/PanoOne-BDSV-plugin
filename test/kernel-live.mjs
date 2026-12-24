import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { copyFile, cp, mkdir, mkdtemp, readFile, rename } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const [hostArg, sampleArg, pythonArg] = process.argv.slice(2);
if (!hostArg || !sampleArg || !pythonArg) throw new Error("请指定宿主、旧项目和元信息 Python 解释器");
const host = resolve(hostArg), sample = resolve(sampleArg);
const packageRoot = resolve("dist");
const manifest = JSON.parse(await readFile(join(packageRoot, "package", "plugin.json"), "utf8"));
const archive = join(packageRoot, `${manifest.id}-${manifest.version}-any.panoplugin`);
const binary = name => join(host, "src-tauri", "target", "debug", name + (process.platform === "win32" ? ".exe" : ""));
await mkdir(".integration", { recursive: true });
const scratch = await mkdtemp(resolve(".integration", "kernel-"));
const temporary = join(scratch, "temporary");
await mkdir(temporary);
const kernelDir = join(scratch, "kernel");
Object.assign(process.env, { TEMP: temporary, TMP: temporary, TMPDIR: temporary, PANOONE_KERNEL_DIR: kernelDir, PANOON_MAPILLARY_PYTHON: resolve(pythonArg),
  PANOONE_PYTHON: resolve(pythonArg), PANOON_DIAGNOSTICS_DIR: join(scratch, "diagnostics"),
  PANOON_AREA_JOB_STATE_FILE: join(scratch, "area.json"), PANOON_CLI_CONFIG: join(scratch, "cli", "config.json") });
const { createServer } = await import(pathToFileURL(join(host, "service-runtime/server.js")).href);
const { createMetadataManager } = await import(pathToFileURL(join(host, "service-runtime/metadata/manager.js")).href);
const metadata = createMetadataManager();
const token = randomBytes(32).toString("hex");
let server, base;
async function startServer() {
  server = createServer({ desktopToken: token, kernelDir, configDir: join(scratch, "settings"),
    pluginsDir: join(scratch, "plugins"), areaJobStateFile: join(scratch, "area.json"),
    workerBinaryPath: binary("panoon-worker"), lanDiscovery: false });
  await new Promise((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok); });
  base = `http://127.0.0.1:${server.address().port}`;
}
async function stopServer() {
  await server.shutdownAcquisitionJobs();
  await server.shutdownAreaJobs();
  await server.shutdownMetadataJobs();
  await server.shutdownPlugins();
  server.closeAllConnections();
  await new Promise(ok => server.close(ok));
}
await startServer();
async function call(path, data) {
  const res = await fetch(base + path, { method: data === undefined ? "GET" : "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data), signal: AbortSignal.timeout(120000) });
  const parsed = await res.json();
  assert(res.ok, JSON.stringify({ path, status: res.status, error: parsed.error }));
  return parsed;
}
async function completed(path, active) {
  const until = Date.now() + 240000;
  let job = await call(path);
  while (active.includes(job.state) && Date.now() < until) {
    await delay(500);
    job = await call(path);
  }
  assert.equal(job.state, "completed", JSON.stringify(job.error ?? job.progress));
  return job;
}
try {
  const install = await call("/v2/plugins/installs", { source: archive });
  await call(`/v2/plugins/installs/${install.id}/accept`, {});
  await call(`/v2/plugins/${manifest.id}/enable`, {});
  const config = await call("/v2/sources/baidu");
  assert.equal(config.settingsSchema.properties.includeHistory.default, true);
  const old = JSON.parse(await readFile(join(sample, "session.json"), "utf8"));
  const interrupted = await call("/v2/sources/baidu/discover", { region: old.batches[0].source.regionGeometry,
    settings: { samplingIntervalMeters: 100, includeHistory: true }, network: { mode: "direct" },
    background: true, project: { parentDir: scratch, name: "Cancelled" } });
  const interruptedPath = "/v2/discovery/jobs/" + interrupted.jobId;
  await call(interruptedPath + "/cancel", {});
  const cancelDeadline = Date.now() + 30000;
  let cancelled = await call(interruptedPath);
  while (cancelled.state === "cancelling" && Date.now() < cancelDeadline) {
    await delay(100);
    cancelled = await call(interruptedPath);
  }
  assert.equal(cancelled.state, "cancelled");
  const projectParent = join(scratch, "projects");
  await copyFile(join(sample, "session.json"), projectParent);
  const workflow = { region: old.batches[0].source.regionGeometry,
    settings: { samplingIntervalMeters: 100, includeHistory: true }, network: { mode: "direct" },
    background: true, project: { parentDir: projectParent, name: "Shanghai" } };
  const failedImport = await call("/v2/sources/baidu/discover", workflow);
  const failedPath = "/v2/discovery/jobs/" + failedImport.jobId;
  let failed = await call(failedPath);
  const deadline = Date.now() + 120000;
  while (["queued", "running"].includes(failed.state) && Date.now() < deadline) {
    await delay(300);
    failed = await call(failedPath);
  }
  assert.equal(failed.error?.code, "import_failed", JSON.stringify(failed.error));
  await stopServer();
  await rename(projectParent, join(scratch, "original-session-copy.json"));
  await mkdir(projectParent);
  await startServer();
  const discovery = await call("/v2/sources/baidu/discover", { ...workflow, network: { mode: "manual", url: "http://127.0.0.1:1" } });
  const { result } = await completed("/v2/discovery/jobs/" + discovery.jobId, ["running", "queued"]);
  assert.equal(result.records, 6, JSON.stringify(result.rejectedRecords));
  const project = result.workspace;
  const batch = project.manifest.batches[0];
  assert.equal(batch.source.kind, "area");
  assert.equal(batch.source.plugin, manifest.id);
  assert.equal(batch.source.discoverySettings.includeHistory, true);
  assert.equal(batch.source.discoveryCompleteness, "complete");
  const records = JSON.parse(await readFile(project.files.json, "utf8"));
  const current = records.find(row => row.capture_type === "current");
  assert(current);
  const cli = (...args) => promisify(execFile)(binary("panoon-tui"), ["--server", base, ...args],
    { windowsHide: true, timeout: 240000 });
  const parsed = await cli("parse", "--provider", "baidu", "--inline", current.id);
  assert(parsed.stdout.includes(current.id));
  const direct = await cli("download", "--provider", "baidu", "--inline", current.id,
    "--output", join(scratch, "by-id"), "--zoom", "2", "--naming-template", "{source_id}.jpg");
  assert(direct.stdout.includes("success=1"), direct.stdout);
  const acquisition = await call(`/v2/projects/${project.manifest.id}/acquisitions`, {
    workspaceDir: project.workspaceDir, revision: batch.rawRevision, assets: [{ kind: "image" }],
    output: { directory: join(scratch, "by-project") }, acquireSettings: { zoom: 2, namingTemplate: "{source_id}.jpg" },
    execution: { mode: "local", network: { mode: "direct" } },
  });
  const taskPath = "/v2/tasks/" + acquisition.id;
  assert.equal((await call(taskPath + "/pause", {})).state, "paused");
  await stopServer();
  await startServer();
  assert.equal((await call(taskPath)).state, "paused");
  await call(taskPath + "/resume", {});
  assert.equal((await call(taskPath + "/cancel", {})).state, "cancelled");
  await call(taskPath + "/retry", {});
  const task = await completed(taskPath, ["queued", "running", "resolving", "planning"]);
  assert.equal(task.progress.success, 6, JSON.stringify(task.progress));
  const oldCopy = join(scratch, "old-project");
  await cp(sample, oldCopy, { recursive: true, preserveTimestamps: true });
  const oldOutput = join(oldCopy, old.downloads[0].outputDir);
  const db = new DatabaseSync(join(oldOutput, ".panoon/downloads.sqlite"), { readOnly: true });
  const saved = db.prepare("SELECT config_json FROM jobs WHERE total = ? ORDER BY created_at_millis LIMIT 1").get(records.length);
  db.close();
  const settings = JSON.parse(saved.config_json);
  const prepare = async (workspaceDir, config, execution, previousDownloadId) => {
    const job = metadata.submit("session_prepare_download", { workspaceDir, revision: "raw", engine: "acquisition",
      config, acquisitionExecution: execution, previousDownloadId });
    return (await metadata.result(job.jobId)).download;
  };
  const previous = old.downloads[0];
  const prepared = await prepare(oldCopy, settings, "local", previous.id);
  const repeated = await prepare(oldCopy, settings, "local", previous.id);
  assert.equal(prepared.previousDownloadId, previous.id);
  assert.equal(prepared.revision, previous.revision);
  assert.equal(repeated.id, prepared.id);
  const reuse = await call(`/v2/projects/${old.id}/acquisitions`, { taskId: prepared.id,
    workspaceDir: oldCopy, revision: prepared.revision, assets: [{ kind: "image" }], acquireSettings: settings,
    output: { directory: prepared.outputDir }, execution: { mode: "local", network: { mode: "direct" } } });
  const reused = await completed("/v2/tasks/" + reuse.id, ["queued", "running"]);
  assert.equal(reused.progress.exists, records.length, JSON.stringify(reused.progress));
  for (const row of records) {
    const file = row.id + "_z2.jpg";
    assert.deepEqual(await readFile(join(prepared.outputDir, file)), await readFile(join(oldOutput, file)));
  }
  const remotePrep = await prepare(project.workspaceDir, { provider: "baidu" }, "p4");
  const pairing = await call("/v2/nodes/pairing/open", {});
  const node = spawn(binary("panoon-worker"), ["run-p4", pairing.joinUrl, "baidu-test-node"], { windowsHide: true, cwd: scratch });
  const stopped = once(node, "close");
  node.stdin.end(JSON.stringify({ code: pairing.code, nodeName: "baidu-test-node", concurrency: 2, network: { mode: "direct" } }));
  node.stdout.resume();
  node.stderr.resume();
  try {
    const until = Date.now() + 60000;
    while (!(await call("/v2/nodes/executors")).executors.some(item => item.nodeId === "baidu-test-node")) {
      assert(node.exitCode === null && Date.now() < until, "p4 节点注册失败");
      await delay(500);
    }
    await call("/v2/nodes/pairing/close", {});
    const remote = await call(`/v2/projects/${project.manifest.id}/acquisitions`, {
      taskId: remotePrep.id, workspaceDir: project.workspaceDir, revision: batch.rawRevision, assets: [{ kind: "image" }],
      output: { directory: remotePrep.outputDir }, acquireSettings: { zoom: 2, namingTemplate: "{source_id}.jpg" },
      execution: { mode: "p4", network: { mode: "direct" } },
    });
    const done = await completed("/v2/tasks/" + remote.id, ["queued", "running"]);
    assert.equal(done.progress.success, records.length, JSON.stringify(done.progress));
    for (const row of records) {
      const file = row.id + ".jpg";
      assert.deepEqual(await readFile(join(scratch, "by-project", file)), await readFile(join(remotePrep.outputDir, file)));
    }
    await call("/v2/nodes/executors/baidu-test-node/drain", {});
  } finally {
    if (node.exitCode === null) node.kill();
    await stopped;
  }
  console.log(JSON.stringify({ scratch, records: records.length, standaloneImages: 1, projectImages: task.progress.success,
    reusedImages: reused.progress.exists, p4Images: records.length, checkpointRecovered: true, pausedResumed: true, cancelledRetried: true }));
} finally {
  await metadata.shutdown();
  if (server.listening) await stopServer();
}
