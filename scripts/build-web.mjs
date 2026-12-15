// Bundles the dashboard into public/, which wrangler serves as static assets.
import { build } from "esbuild";
import { copyFile, mkdir, rm } from "node:fs/promises";

const out = "public";
await rm(out, { recursive: true, force: true });
await mkdir(`${out}/admin`, { recursive: true });

const common = { bundle: true, minify: true, sourcemap: false, target: "es2022", logLevel: "warning" };
await Promise.all([
  build({ ...common, entryPoints: ["web/app.ts"], outfile: `${out}/app.js`, format: "esm" }),
  build({ ...common, entryPoints: ["web/play-worker.ts"], outfile: `${out}/play-worker.js`, format: "esm" }),
  build({ ...common, entryPoints: ["web/styles.css"], outfile: `${out}/styles.css` }),
  build({ ...common, entryPoints: ["web/admin/admin.ts"], outfile: `${out}/admin/admin.js`, format: "esm" }),
  build({ ...common, entryPoints: ["web/admin/train-worker.ts"], outfile: `${out}/admin/train-worker.js`, format: "esm" }),
  copyFile("web/admin/index.html", `${out}/admin/index.html`),
  copyFile("web/_headers", `${out}/_headers`),
  copyFile("web/index.html", `${out}/index.html`),
  copyFile("web/robots.txt", `${out}/robots.txt`),
  copyFile("web/favicon.svg", `${out}/favicon.svg`),
  copyFile("web/favicon.ico", `${out}/favicon.ico`),
  copyFile("web/apple-touch-icon.png", `${out}/apple-touch-icon.png`),
  copyFile("web/sitemap.xml", `${out}/sitemap.xml`),
  copyFile("web/86c30e3e138a0d73d293058cd49cb8e6.txt", `${out}/86c30e3e138a0d73d293058cd49cb8e6.txt`),
]);
console.log("built public/");
