const [path, size] = process.argv.slice(2);
const words = new Uint32Array(Number(size) / 4);

// Must match probe.c.
let state = 1;
for (let i = 0; i < words.length; i++) {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  words[i] = state;
}

await Bun.write(path, words);
