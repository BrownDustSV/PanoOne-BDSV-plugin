import { setImmediate as yieldLoop } from "node:timers/promises";
import { runPlugin, PluginError } from "@panoone/sdk";
import { openCheckpoint } from "@panoone/sdk/checkpoint";
import { createClient, validId } from "./baidu.mjs";
import { sampleRegion } from "./region.mjs";
import imagePlan from "./image-plan.json" with { type: "json" };

function parseIds({ text }) {
  if (typeof text !== "string") throw new PluginError("invalid_data", "请输入 SVID 列表");
  const ids = new Set(), invalid = [];
  let duplicates = 0;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const value = line.trim();
    if (!value || value.startsWith("#")) continue;
    if (!validId(value)) invalid.push({ line: index + 1, source: value.slice(0, 120), reason: "INVALID_BAIDU_SVID" });
    else if (ids.has(value)) duplicates++;
    else ids.add(value);
  }
  return { ids: [...ids], invalid, duplicates };
}

async function lookup({ ids }, ctx) {
  const client = createClient(ctx);
  const records = [], missing = [];
  const results = await Promise.all(ids.map(id => validId(id) ? client.lookup(id) : null));
  for (const [i, record] of results.entries()) {
    if (record) records.push(record);
    else missing.push({ id: ids[i], reason: validId(ids[i]) ? "not_found" : "invalid_id" });
  }
  return { records, missing };
}

async function estimate({ region, settings = {} }, ctx) {
  let requests = 0;
  for (const point of sampleRegion(region, settings.samplingIntervalMeters ?? 100)) {
    ctx.signal.throwIfAborted();
    requests++;
    if (requests % 4096 === 0) await yieldLoop();
  }
  return { estimate: { requests } };
}

async function discover({ region, settings = {}, taskId, checkpoint }, ctx) {
  const client = createClient(ctx);
  const journal = checkpoint ? openCheckpoint(ctx, taskId) : null;
  const completed = new Set(), emitted = new Set();
  let failed = 0;
  async function emit(entries) {
    const records = [];
    for (const { point, images } of entries) {
      completed.add(point);
      for (const image of images) {
        if (emitted.has(image.id)) continue;
        emitted.add(image.id);
        records.push(image);
      }
    }
    if (records.length) await ctx.emitRecords(records, { cursor: String(completed.size) });
  }
  if (journal) for await (const entry of journal.entries()) await emit([entry]);
  async function collect(points) {
    const results = await Promise.allSettled(points.map(point => client.discover(point, settings.includeHistory ?? true)));
    ctx.signal.throwIfAborted();
    const entries = [];
    for (const [i, result] of results.entries()) {
      const point = points[i].join(",");
      if (result.status === "fulfilled") entries.push({ point, images: result.value });
      else {
        failed++;
        ctx.log("error", "baidu.probe_failed", "百度街景采样请求失败", { category: result.reason.category, failed });
      }
    }
    if (!entries.length) throw results[0].reason;
    if (journal && entries.length) await journal.append(entries);
    await emit(entries);
    ctx.progress({ stage: "discover", done: completed.size + failed, unit: "locations" });
  }
  let points = [];
  for (const point of sampleRegion(region, settings.samplingIntervalMeters ?? 100)) {
    ctx.signal.throwIfAborted();
    if (completed.has(point.join(","))) continue;
    points.push(point);
    if (points.length === 96) { await collect(points); points = []; }
  }
  if (points.length) await collect(points);
  return { summary: { records: emitted.size, completeness: failed ? "partial" : "complete", failedLocations: failed } };
}

function resolve({ assets = [{ kind: "image" }], acquireSettings = {} }) {
  const zoom = acquireSettings.plugin?.zoom ?? acquireSettings.zoom ?? 3;
  if (![2, 3, 4].includes(zoom)) throw new PluginError("invalid_data", "百度街景支持 z2、z3 和 z4");
  if (!assets.length || assets.some(({ kind }) => !["image", "image/equirect"].includes(kind))) {
    throw new PluginError("unsupported", "百度街景提供全景影像");
  }
  const plan = structuredClone(imagePlan);
  const attempts = acquireSettings.tileRetries ?? 4;
  if (!Number.isSafeInteger(attempts) || attempts < 0) throw new PluginError("invalid_data", "瓦片重试次数必须为非负整数");
  plan.fetch.retries.attempts = attempts;
  plan.output.vars.zoom = String(zoom);
  plan.fetch.cols = String(2 ** (zoom - 1));
  plan.fetch.rows = String(2 ** (zoom - 2));
  return { templates: [plan] };
}

runPlugin({ methods: {
  "source.parseIds": parseIds, "source.lookup": lookup, "source.estimate": estimate,
  "source.discover": discover, "source.resolve": resolve
} });
