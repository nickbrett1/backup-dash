// Generates the PNG icon set from static/icon.svg.
//
//   npm install --no-save sharp && node scripts/gen-icons.mjs
//
// sharp is not a project dependency: this runs rarely, only when the artwork
// changes. The PNGs it produces are committed, so the build never needs it.
// (ImageMagick's built-in SVG renderer cannot handle the gradients in the
// source, hence sharp/librsvg here.)
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import sharp from "sharp";

const staticDir = path.resolve(fileURLToPath(import.meta.url), "../../static");
const svg = await readFile(path.join(staticDir, "icon.svg"));

// Square, opaque, background-filled: iOS/Android apply their own mask.
// The artwork sits inside the inner 80% safe circle, so the 512px master is
// also reused as the maskable icon without redrawing it.
const targets = [
  { file: "apple-touch-icon.png", size: 180 }, // iOS home screen
  { file: "icon-192.png", size: 192 },
  { file: "icon-512.png", size: 512 },
  { file: "icon-maskable-512.png", size: 512 },
  { file: "favicon.png", size: 64 },
];

for (const { file, size } of targets) {
  await sharp(svg, { density: 384 })
    .resize(size, size, { fit: "cover" })
    .flatten({ background: "#0b0e14" })
    .png({ compressionLevel: 9 })
    .toFile(path.join(staticDir, file));
  console.log(`static/${file} (${size}x${size})`);
}
