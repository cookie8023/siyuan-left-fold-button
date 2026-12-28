import { build, context } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import AdmZip from "adm-zip";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const watch = process.argv.includes("--watch");

function copyIfExists(from, to) {
  if (!fs.existsSync(from)) return;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true });
}

function prepareDist() {
  fs.rmSync(dist, { recursive: true, force: true });
  fs.mkdirSync(dist, { recursive: true });
}

function copyStaticFiles() {
  copyIfExists(path.join(root, "plugin.json"), path.join(dist, "plugin.json"));
  copyIfExists(path.join(root, "README.md"), path.join(dist, "README.md"));
  copyIfExists(path.join(root, "README.zh-CN.md"), path.join(dist, "README.zh-CN.md"));
  copyIfExists(path.join(root, "LICENSE"), path.join(dist, "LICENSE"));
  copyIfExists(path.join(root, "icon.png"), path.join(dist, "icon.png"));
  copyIfExists(path.join(root, "i18n"), path.join(dist, "i18n"));
}

function writeZip() {
  const zip = new AdmZip();
  // 压缩包根目录直接放 plugin.json / index.js / index.css，符合思源集市包规范
  zip.addLocalFolder(dist);
  const out = path.join(root, "package.zip");
  zip.writeZip(out);
  console.log(`已生成 ${path.relative(root, out)} (${(fs.statSync(out).size / 1024).toFixed(1)} KB)`);
}

const buildOptions = {
  entryPoints: [path.join(root, "main.ts")],
  outfile: path.join(dist, "index.js"),
  bundle: true,
  format: "cjs",
  platform: "browser",
  target: ["es2018"],
  external: ["siyuan"],
  loader: { ".css": "css" },
  minify: !watch,
  sourcemap: watch ? "inline" : false,
  legalComments: "none",
  logLevel: "info",
};

if (watch) {
  prepareDist();
  copyStaticFiles();
  const ctx = await context(buildOptions);
  await ctx.watch();
  console.log("正在监听 main.ts / style.css ...");
} else {
  prepareDist();
  await build(buildOptions);
  copyStaticFiles();

  if (!fs.existsSync(path.join(dist, "index.css"))) {
    throw new Error("构建未生成 dist/index.css，请检查 main.ts 是否引入了 style.css");
  }
  writeZip();
}