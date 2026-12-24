/** Builds the deployable site: bun tools/build-site.ts writes dist/site from web/ and catalog.json. */
import { copyFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const site = join(root, "dist/site");

await rm(site, { recursive: true, force: true });
await mkdir(site, { recursive: true });
const result = await Bun.build({ entrypoints: [join(root, "web/index.html")], outdir: site, minify: true });
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
// Only used until the Worker has published its own copy to R2, or when R2 can't be read.
await copyFile(join(root, "catalog.json"), join(site, "catalog.json"));
// The site and the console's home screen share one icon.
await copyFile(join(root, "spike/payload/icon/icon0.svg"), join(site, "icon.svg"));
for (const output of result.outputs) console.log(`${output.path.slice(root.length + 1)} ${output.size} bytes`);
