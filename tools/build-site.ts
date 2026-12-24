/** Builds the deployable site: bun tools/build-site.ts writes dist/site from web/ and dist/catalog.json. */
import { copyFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const site = join(root, "dist/site");
const catalog = join(root, "dist/catalog.json");

if (!(await Bun.file(catalog).exists())) {
  console.error("dist/catalog.json is missing. Run bun tools/catalog.ts first.");
  process.exit(1);
}

await rm(site, { recursive: true, force: true });
await mkdir(site, { recursive: true });
const result = await Bun.build({ entrypoints: [join(root, "web/index.html")], outdir: site, minify: true });
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
await copyFile(catalog, join(site, "catalog.json"));
for (const output of result.outputs) console.log(`${output.path.slice(root.length + 1)} ${output.size} bytes`);
