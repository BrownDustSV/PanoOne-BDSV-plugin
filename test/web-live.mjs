import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import { join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const [hostArg, launcherArg, browserArg, pythonArg, sampleArg, runtime = "web"] = process.argv.slice(2);
if (!sampleArg) throw new Error("请指定宿主目录、Web launcher、浏览器、Python 和旧项目的路径");
assert(["web", "desktop"].includes(runtime));
const host = resolve(hostArg);
const { chromium } = await import(pathToFileURL(join(host, "node_modules/playwright-core/index.mjs")).href);
const manifest = JSON.parse(await readFile("package/plugin.json", "utf8"));
const archive = resolve("dist", `${manifest.id}-${manifest.version}-any.panoplugin`);
await mkdir(".integration", { recursive: true });
const scratch = await mkdtemp(resolve(".integration/" + runtime + "-"));
const temporary = join(scratch, "temporary");
await mkdir(temporary);
Object.assign(process.env, { TMP: temporary, TMPDIR: temporary, TEMP: temporary });
const old = JSON.parse(await readFile(join(resolve(sampleArg), "session.json"), "utf8"));
const oldImages = JSON.parse(await readFile(join(resolve(sampleArg), old.rawRevisions[0].directory, "images.json"), "utf8"));
const currentId = oldImages.find(record => record.capture_type === "current").id;
const region = join(scratch, "region.geojson");
await writeFile(region, JSON.stringify(old.batches[0].source.regionGeometry));
async function reservePort() {
  const socket = net.createServer();
  await new Promise((ok, fail) => socket.once("error", fail).listen(0, "127.0.0.1", ok));
  return socket;
}
async function waitForImages(directory, count) {
  const deadline = Date.now() + 300000;
  while (Date.now() < deadline) {
    const files = existsSync(directory) ? await readdir(directory, { recursive: true }) : [];
    const images = files.filter(name => /\.jpe?g$/i.test(name));
    if (images.length === count) {
      const journal = join(scratch, "acquisitions.json");
      if (existsSync(journal)) {
        const { tasks } = JSON.parse(await readFile(journal, "utf8"));
        if (tasks.some(task => task.state === "completed" && task.progress.success === count)) {
          for (const name of images) assert((await readFile(join(directory, name))).length > 0);
          return;
        }
      }
    }
    await delay(500);
  }
  throw new Error(`未在 ${directory} 找到 ${count} 张 JPEG`);
}
const first = await reservePort();
const second = await reservePort();
const webPort = first.address().port, controllerPort = second.address().port;
await Promise.all([first, second].map(socket => new Promise(ok => socket.close(ok))));
let preview;
if (runtime === "desktop") {
  const vite = await import(pathToFileURL(join(host, "node_modules/vite/dist/node/index.js")).href);
  preview = await vite.preview({ root: host, configFile: false, logLevel: "error", preview: { host: "127.0.0.1", port: 1420, strictPort: true } });
}
const launcher = spawn(resolve(launcherArg), runtime === "desktop" ? [] : ["--bind", "127.0.0.1", "--port", String(webPort), "--dist-dir", join(host, "dist")], {
  cwd: host, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env,
    PANOONE_CONFIG_DIR: join(scratch, "config"), PANOONE_KERNEL_DIR: join(scratch, "kernel"),
    PANOONE_PLUGINS_DIR: join(scratch, "plugins"), PANOON_RUNTIME_STATE_DIR: join(scratch, "runtime"),
    PANOON_DIAGNOSTICS_DIR: join(scratch, "diagnostics"), PANOON_AREA_JOB_STATE_FILE: join(scratch, "area.json"),
    PANOON_DISTRIBUTED_STATE_FILE: join(scratch, "distributed-jobs.json"),
    PANOON_MAPILLARY_PYTHON: resolve(pythonArg), PANOON_NODE_BIN: process.execPath,
    PANOON_USER_SETTINGS_FILE: join(scratch, "user-settings.json"),
    ...(runtime === "desktop" ? { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${webPort}`,
      WEBVIEW2_USER_DATA_FOLDER: join(scratch, "webview"), PANOON_WEBVIEW_DATA_DIR: join(scratch, "webview"),
      PANOON_DEV_SHOW_MAIN: "1" } : {}),
  },
});
const closed = once(launcher, "close");
launcher.stderr.resume();
const lines = createInterface({ input: launcher.stdout });
let browser, page;
function configureWorkspace({ controllerPort, scratch }) {
  localStorage.setItem("panoon.workerSetup.v1", JSON.stringify({ controllerPort }));
  const config = JSON.parse(localStorage.getItem("panoon.config.v1") || "{}");
  localStorage.setItem("panoon.config.v1", JSON.stringify({ ...config, workspaceRoot: scratch, workspaceName: "External" }));
}
async function openWeb() {
  const token = await new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(new Error("Web launcher 启动超时")), 120000);
    lines.on("line", line => {
      const match = /Token[：:]\s*([a-f0-9]{64})/i.exec(line);
      if (match) { clearTimeout(timer); ok(match[1]); }
    });
    launcher.once("close", () => { clearTimeout(timer); fail(new Error("Web launcher 已退出")); });
  });
  browser = await chromium.launch({ executablePath: resolve(browserArg), headless: true });
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 960 } });
  await context.addInitScript(configureWorkspace, { controllerPort, scratch });
  page = await context.newPage();
  page.setDefaultTimeout(35000);
  await page.goto(`http://127.0.0.1:${webPort}/`, { waitUntil: "domcontentloaded" });
  await page.locator('input[type="password"]').fill(token);
  await page.getByRole("button", { name: /^(Connect|建立连接)$/ }).click();
  await page.getByRole("button", { name: /^(New project|新建项目)$/ }).click({ timeout: 120000 });
  const folder = page.getByRole("dialog");
  await folder.getByRole("textbox").fill(join(scratch, "Shanghai"));
  await folder.getByRole("button", { name: /^(确定|OK)$/ }).click();
}
async function openDesktop() {
  const endpoint = `http://127.0.0.1:${webPort}`;
  const deadline = Date.now() + 90000;
  while (!(await fetch(endpoint + "/json/version", { signal: AbortSignal.timeout(1000) }).catch(() => null))?.ok) {
    assert(launcher.exitCode === null && Date.now() < deadline, "桌面窗口启动失败");
    await delay(200);
  }
  browser = await chromium.connectOverCDP(endpoint);
  const context = browser.contexts()[0];
  while (!(page = context.pages().find(item => /^https?:/.test(item.url()) && !new URL(item.url()).searchParams.has("window")))) {
    assert(Date.now() < deadline, "无法找到桌面主窗口");
    await delay(200);
  }
  await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === "function");
  await page.evaluate(configureWorkspace, { controllerPort, scratch });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === "function");
  await page.evaluate(async parentDir => {
    const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
    const workspace = await invoke("metadata_request", { request: { action: "session_create", kind: "project", name: "Shanghai", parentDir } });
    await invoke("stage_project_workspace", { path: workspace.workspaceDir, workspace });
    await invoke("show_main_window", { mode: "project", projectDir: workspace.workspaceDir });
  }, scratch);
}
try {
  if (runtime === "desktop") await openDesktop();
  else await openWeb();
  page.setDefaultTimeout(35000);
  await page.getByRole("button", { name: /^(Plugins|插件)$/ }).click();
  await page.locator("[data-plugin-manager-tab]").waitFor({ timeout: 90000 });
  const source = page.locator("#plugins-source");
  await source.fill(archive);
  await page.getByRole("button", { name: /^(Check package|检查插件包|检查安装包|检查包)$/ }).click();
  const review = page.getByRole("dialog");
  await review.getByText(manifest.id, { exact: true }).waitFor();
  await review.getByRole("button", { name: /^(Install|安装|确认安装)$/ }).click();
  const item = page.locator(`[data-plugin-id="${manifest.id}"]`);
  const enable = item.getByRole("button", { name: /^(Enable|启用)$/ });
  const disable = item.getByRole("button", { name: /^(Disable|禁用|停用)$/ });
  await item.waitFor();
  if (await enable.count()) await enable.click();
  await disable.waitFor();
  const catalog = () => page.evaluate(async controllerPort => {
    const response = await window.__TAURI_INTERNALS__.invoke("kernel_request", { controllerPort, method: "GET", path: "/v2/sources", body: null });
    return response.body.sources.map(item => item.namespace);
  }, controllerPort);
  assert((await catalog()).includes("baidu"));
  await disable.click();
  await enable.waitFor();
  assert(!(await catalog()).includes("baidu"));
  await enable.click();
  await disable.waitFor();
  assert((await catalog()).includes("baidu"));
  await page.screenshot({ path: join(scratch, "installed.png") });
  const nav = page.locator(".app-nav-item").filter({ hasText: /Collect metadata|元信息采集|采集元信息/ });
  await nav.click();
  const picker = page.locator("#area-source");
  await picker.click();
  await page.getByRole("option", { name: /Baidu|百度/ }).click();
  await page.waitForFunction(() => document.querySelector("#source-discovery-settings")?.value.includes("includeHistory"));
  const settings = JSON.parse(await page.locator("#source-discovery-settings").inputValue());
  assert.equal(settings.includeHistory, true);
  if (runtime === "desktop") {
    await page.getByText(/^(Area JSON|输入区域 JSON)$/).click();
    await page.locator('textarea[id$="-json"]').fill(await readFile(region, "utf8"));
    await page.getByRole("button", { name: /^(Apply area JSON|应用区域 JSON)$/ }).click();
  } else {
    await page.getByRole("button", { name: /^(Area files|区域文件)$/ }).click();
    await page.getByRole("button", { name: /^(Open area JSON|打开区域 JSON)$/ }).click();
    await page.getByRole("dialog").getByRole("textbox").fill(region);
    await page.getByRole("dialog").getByRole("button", { name: /^(确定|OK)$/ }).click();
  }
  await page.getByRole("button", { name: /^(Estimate collection|估算采集量)$/ }).click();
  await page.getByRole("status").filter({ hasText: /\b1 (request\b|次请求)/ }).waitFor();
  await page.screenshot({ path: join(scratch, "source.png") });
  await page.getByRole("button", { name: /^(Collect new batch|开始采集新批次)$/ }).click();
  await page.getByRole("button", { name: /^(Re-collect this area|重新采集当前范围)$/ }).waitFor({ timeout: 180000 });
  const saved = JSON.parse(await readFile(join(scratch, "Shanghai/session.json"), "utf8"));
  const collected = saved.batches.find(item => item.provider === "baidu");
  assert.equal(collected.summary.count, 6);
  assert.equal(collected.source.discoveryCompleteness, "complete");
  await page.locator(".app-nav-item").filter({ hasText: /Download images|影像下载|下载影像/ }).click();
  await page.locator(".session-download-summary").getByText(/Baidu|百度/).first().waitFor();
  await page.getByRole("combobox", { name: "百度街景分辨率等级" }).click();
  await page.getByRole("option", { name: "2", exact: true }).click();
  await page.locator("[data-download-submit]").click();
  await waitForImages(join(scratch, "Shanghai/downloads"), 6);
  await page.screenshot({ path: join(scratch, "download.png") });
  const external = page.locator("#session-external-download");
  await external.getByRole("button", { name: /Download from external ID|从外部 ID/ }).click();
  await external.locator("#imagery-provider").click();
  await page.getByRole("option", { name: /Baidu|百度/ }).click();
  await external.getByRole("combobox", { name: "百度街景分辨率等级" }).click();
  await page.getByRole("option", { name: "3", exact: true }).click();
  await external.locator("#inline-panoids").fill(currentId);
  const outputDir = resolve(await external.locator("#output-directory").inputValue());
  assert(outputDir.startsWith(scratch + sep), "下载目录必须位于本次验证目录");
  await external.locator(".launch-primary").click();
  await waitForImages(outputDir, 1);
  console.log(JSON.stringify({ scratch, runtime, installed: true, disabled: true, enabled: true,
    records: collected.summary.count, projectImages: 6, externalImages: 1, sourceSettings: settings }));
} catch (error) {
  if (page) {
    await page.screenshot({ path: join(scratch, "failure.png"), timeout: 5000 }).catch(() => {});
    console.error("Web UI:", await page.getByRole("heading").allTextContents());
    console.error("页面提示:", await page.getByRole("alert").allTextContents());
  }
  throw error;
} finally {
  if (page) await page.evaluate(async () => {
    await window.__TAURI_INTERNALS__?.invoke("stop_local_service", {});
  }).catch(() => {});
  if (browser) await browser.close();
  if (launcher.exitCode === null) launcher.kill();
  await closed;
  if (preview) await new Promise(ok => preview.httpServer.close(ok));
}
