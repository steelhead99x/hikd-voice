import { copyFileSync, mkdirSync } from "node:fs";
mkdirSync("wasm", { recursive: true });
copyFileSync("target/wasm32-unknown-unknown/release/hikd_audio.wasm", "wasm/hikd_audio.wasm");
console.log("wasm/hikd_audio.wasm updated");
