const [outPath, ...files] = process.argv.slice(2);

const catalog = await Promise.all(
  files.map(async (path) => {
    const bytes = await Bun.file(path).bytes();
    const file = path.split("/").at(-1)!;
    return {
      id: file.replace(/\.elf$/, ""),
      version: "1.0",
      file,
      size: bytes.length,
      sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
    };
  }),
);

await Bun.write(outPath, JSON.stringify(catalog, null, 2) + "\n");
