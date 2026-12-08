// Authoritative vector geometry -> transparent PNG -> all Windows icon sizes.
const { chromium } = require("playwright");
const fs = require("node:fs");
const path = require("node:path");
const { iconCrop } = require("./icon-layout.cjs");
const { SPEC, createGeometry, buildLogoSvg } = require("./brand-geometry.cjs");
async function main() {
    const root = path.resolve(__dirname, "..");
    const geometry = createGeometry();
    const svg = buildLogoSvg(geometry);
    const browser = await chromium.launch({ channel: "msedge", headless: true });
    const sizes = [16, 24, 32, 48, 64, 128, 256];
    const pngBuffer = uri => Buffer.from(uri.split(",", 2)[1], "base64");
    let product;
    try {
      const page = await browser.newPage();
      const image = await page.evaluate(async ({ svg, size }) => {
        const source = new Image();
        source.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
        await source.decode();
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = size;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        context.drawImage(source, 0, 0);
        window.logoCanvas = canvas;
        return { png: canvas.toDataURL(), pixels: Array.from(context.getImageData(0, 0, size, size).data) };
      }, { svg, size: SPEC.size });
      const layout = iconCrop(image.pixels, SPEC.size, SPEC.size);
      const pngs = await page.evaluate(({ crop, sizes }) => sizes.map(size => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = size;
        const context = canvas.getContext("2d");
        context.imageSmoothingQuality = "high";
        context.drawImage(window.logoCanvas, crop.x, crop.y, crop.width, crop.height, 0, 0, size, size);
        return canvas.toDataURL();
      }), { crop: layout.crop, sizes: [layout.crop.width, ...sizes] });
      product = { layout, logo: pngBuffer(image.png), icon: pngBuffer(pngs[0]), pngs: pngs.slice(1).map(pngBuffer) };
    } finally { await browser.close(); }
    const { layout, logo, icon, pngs } = product;
    fs.writeFileSync(path.join(root, "public/ass-logo.svg"), svg);
    fs.writeFileSync(path.join(root, "public/ass-logo.png"), logo);
    fs.mkdirSync(path.join(root, "design/logo"), { recursive: true });
    fs.writeFileSync(path.join(root, "design/logo/ass-fitted-geometry.json"), JSON.stringify({
      source: "public/ass-logo-reference.svg", spec: SPEC,
      roots: geometry.roots.map(({ id, minimum, contour }) => ({ id, minimum, contour })),
      perimeter: geometry.perimeter, edgeKinds: geometry.facets.map(({ type, id }) => ({ type, id })), hub: geometry.hub,
    }, null, 2) + "\n");
    // Every UI and Windows icon consumes the same tightly framed SVG export.
    fs.writeFileSync(path.join(root, "public/ass-app-icon.png"), icon);
    fs.writeFileSync(path.join(root, 'design/logo/ass-preview.png'), pngs.at(-1));
    const header = Buffer.alloc(6 + 16 * sizes.length);
    header.writeUInt16LE(1, 2);
    header.writeUInt16LE(sizes.length, 4);
    let offset = header.length;
    sizes.forEach((size, i) => {
      const at = 6 + i * 16;
      header[at] = size % 256;
      header[at + 1] = size % 256;
      header.writeUInt16LE(1, at + 4);
      header.writeUInt16LE(32, at + 6);
      header.writeUInt32LE(pngs[i].length, at + 8);
      header.writeUInt32LE(offset, at + 12);
      offset += pngs[i].length;
    });
    fs.mkdirSync(path.join(root, "assets"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "assets/ass.ico"),
      Buffer.concat([header, ...pngs]),
    );
    console.log("Exported ASS icon: 16–256px; artwork " + (layout.occupancy * 100).toFixed(1) + "%");
}
main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
