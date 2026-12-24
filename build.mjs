import { copyFile, mkdir, readdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import manifest from "./package/plugin.json" with { type: "json" };
import pkg from "./package.json" with { type: "json" };

const root = fileURLToPath(new URL(".", import.meta.url));
const host = resolve(process.argv[2] || process.env.PANOONE_SOURCE_DIR || "");
if (!process.argv[2] && !process.env.PANOONE_SOURCE_DIR) throw new Error("请指定 PanoOne 插件 SDK 所在的仓库目录");
if (pkg.name !== manifest.id || pkg.version !== manifest.version) throw new Error("请核对 package.json 与 plugin.json 的 ID 及版本");
const output = join(root, "dist", "package");
const declarations = ["plugin.json", "discovery.json", "download.json", "fields.json", "THIRD_PARTY.md", "LICENSE-jsts.txt"];
const licenses = {
  gcoord: "LICENSE", proj4: "LICENSE.md", mgrs: "license.md", "wkt-parser": "LICENSE.md",
  "p-limit": "license", "p-try": "license", fastpriorityqueue: "LICENSE",
};
const allowed = new Set([...declarations, manifest.runtime.entry, ...Object.keys(licenses).map(name => `LICENSE-${name}.txt`)]);
await mkdir(output, { recursive: true });
for (const file of await readdir(output, { withFileTypes: true })) {
  if (!file.isFile() || !allowed.has(file.name)) throw new Error(`请检查打包目录中的额外文件：${file.name}`);
}
for (const name of declarations) await copyFile(join(root, "package", name), join(output, name));
for (const [name, file] of Object.entries(licenses)) {
  await copyFile(join(root, "node_modules", name, file), join(output, `LICENSE-${name}.txt`));
}
await build({
  absWorkingDir: root, entryPoints: [join(root, "src", "main.mjs")], outfile: join(output, manifest.runtime.entry),
  platform: "node", target: "node24", format: "esm", bundle: true, legalComments: "eof",
  minifyWhitespace: true, lineLimit: 120,
  alias: {
    "@panoone/sdk": join(host, "sdk/node/src/index.mjs"),
    "@panoone/sdk/checkpoint": join(host, "sdk/node/src/checkpoint.mjs"),
    "@panoone/sdk/geo": join(host, "sdk/node/src/geo.mjs")
  }
});
for (const [name, args] of [["update-files", [output]], ["update-files", [output, "--check"]], ["pack", [output, "--out", join(root, "dist")]]]) {
  execFileSync(process.execPath, [join(host, "scripts/plugins", name + ".mjs"), ...args], { stdio: "inherit" });
}
