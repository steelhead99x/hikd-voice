import { copyFileSync, existsSync, mkdirSync } from "node:fs";
mkdirSync("wasm", { recursive: true });
for (const name of ["hikd_audio.wasm", "hikd_rind.wasm"]) {
  const src = `target/wasm32-unknown-unknown/release/${name}`;
  if (!existsSync(src)) {
    console.warn(`skip ${name}: ${src} not built`);
    continue;
  }
  copyFileSync(src, `wasm/${name}`);
  console.log(`wasm/${name} updated`);
}
