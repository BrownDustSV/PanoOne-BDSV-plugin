import { setTimeout as delay } from "node:timers/promises";
import gcoord from "gcoord";
import limit from "p-limit";
import { PluginError, throwForStatus } from "@panoone/sdk";

export const validId = (value) => typeof value === "string" && /^[A-Za-z0-9]{10,64}$/.test(value);
const referer = "https://maps.baidu.com/";
const endpoint = "https://mapsv0.bdimg.com/";

function invalid(message) {
  return new PluginError("invalid_data", message);
}

function captureDate(item) {
  const value = String(item.Date || item.Time || "");
  if (!value) return { captured_at: null, time_precision: null, date: null, capture_date: "" };
  const match = /^(\d{4})(\d{2})(\d{2})?$/.exec(value);
  if (!match) throw invalid("百度拍摄日期格式无效");
  const year = Number(match[1]), month = Number(match[2]), day = match[3] ? Number(match[3]) : null;
  const time = new Date(Date.UTC(year, month - 1, day ?? 1));
  if (time.getUTCFullYear() !== year || time.getUTCMonth() !== month - 1 || time.getUTCDate() !== (day ?? 1)) {
    throw invalid("百度拍摄日期超出范围");
  }
  return { captured_at: day === null ? null : time.getTime(), time_precision: day === null ? "month" : "day",
    date: { year, month, day }, capture_date: [match[1], match[2], match[3]].filter(Boolean).join("-") };
}

function imageRecord(item, currentId) {
  if (!validId(item.ID) || ![item.X, item.Y].every(Number.isFinite)) throw invalid("百度元信息缺少影像标识或拍摄坐标");
  const meters = [item.X / 100, item.Y / 100];
  const [longitude, latitude] = gcoord.transform(meters.slice(), gcoord.BD09MC, gcoord.WGS84);
  if (!Number.isFinite(longitude) || Math.abs(longitude) > 180 || !Number.isFinite(latitude) || Math.abs(latitude) > 90) {
    throw invalid("百度拍摄坐标超出范围");
  }
  return { source: "baidu", provider: "baidu", id: item.ID, source_id: item.ID, kind: "image", image_type: "panorama",
    is_pano: true, longitude, latitude, location_source: "image", original_crs: { code: "BD09MC", coordinates: meters },
    heading: Number.isFinite(item.Heading) ? (item.Heading % 360 + 360) % 360 : null,
    ...captureDate(item), ...(currentId ? { current_pano_id: currentId, capture_type: item.ID === currentId ? "current" : "historic" } : {}) };
}

export function createClient(ctx) {
  const svidRequests = limit(64);
  const metadataRequests = limit(32);
  const cache = new Map();

  async function query(parameters) {
    const url = new URL(endpoint);
    url.search = new URLSearchParams(parameters).toString();
    for (let attempt = 1; ; attempt++) {
      ctx.signal.throwIfAborted();
      if (parameters.qt === "sdata") await delay(100 + Math.random() * 200, undefined, { signal: ctx.signal });
      const timeout = AbortSignal.timeout(10_000);
      const signal = AbortSignal.any([ctx.signal, timeout]);
      try {
        const response = await ctx.fetch(url.href, { headers: { Referer: referer }, signal });
        if (!response.ok) {
          await response.body?.cancel();
          throwForStatus(response);
        }
        const payload = await response.json();
        if (payload.result?.error === 404) return null;
        if (payload.result?.error !== 0 || !payload.content) throw invalid("百度查询返回了无效数据");
        return payload.content;
      } catch (cause) {
        ctx.signal.throwIfAborted();
        const error = timeout.aborted ? new PluginError("timeout", "百度请求超时", { retryable: true }) : cause;
        if (attempt === 10 || !(error.details?.retryable || error.category === "network")) throw error;
        ctx.log("warn", "baidu.request_retry", "重试百度街景请求", { attempt, query: parameters.qt });
        const wait = parameters.qt === "qsdata" ? 300 + Math.random() * 800 : 0;
        await delay(Math.max(wait, error.details?.retryAfterMs ?? 0), undefined, { signal: ctx.signal });
      }
    }
  }

  function details(id) {
    if (!validId(id)) throw invalid("百度街景 SVID 无效");
    if (cache.has(id)) return cache.get(id);
    const pending = metadataRequests(async () => {
      const rows = await query({ qt: "sdata", sid: id });
      if (rows === null) return null;
      const item = Array.isArray(rows) && rows.find(row => row.ID === id);
      if (!item) throw invalid("百度元信息缺少对应的 SVID");
      return item;
    });
    cache.set(id, pending);
    if (cache.size > 2048) cache.delete(cache.keys().next().value);
    pending.catch(() => { if (cache.get(id) === pending) cache.delete(id); });
    return pending;
  }

  return {
    async lookup(id) {
      const item = await details(id);
      return item && imageRecord(item);
    },
    async discover([lng, lat], history) {
      const [x, y] = gcoord.transform([lng, lat], gcoord.WGS84, gcoord.BD09MC);
      const nearest = await svidRequests(() => query({ qt: "qsdata", x, y, l: 17, action: 0, mode: "day" }));
      if (nearest === null) return [];
      const root = await details(nearest.id);
      if (!root) throw invalid("百度位置查询返回的 SVID 缺少元信息");
      const records = [imageRecord(root, root.ID)];
      if (history) {
        for (const id of new Set((root.TimeLine ?? []).map(item => item.ID))) {
          if (id === root.ID) continue;
          const item = await details(id);
          if (!item) throw invalid("百度历史影像缺少元信息");
          records.push(imageRecord(item, root.ID));
        }
      }
      return records;
    }
  };
}
