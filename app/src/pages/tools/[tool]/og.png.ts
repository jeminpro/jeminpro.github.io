// The share image of each tool (src/data/tools.yaml): the picture a link to the
// tool shows on WhatsApp, Reddit, X and the like. 1200×630, the size they all
// use: the tool's art in white on its colour, with its name and description.
// ToolLayout points og:image at it.
import type { APIRoute, GetStaticPaths } from "astro";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { getTools, toolSlug, type Tool } from "../../../utils/tools";

export const getStaticPaths = (() =>
	getTools().map((tool) => ({ params: { tool: toolSlug(tool) }, props: { tool } }))) satisfies GetStaticPaths;

const WIDTH = 1200;
const HEIGHT = 630;
// The site's red, for a tool without an app colour of its own.
const BRAND = "#d35244";
const FONT = "'Segoe UI', Inter, Helvetica, Arial, 'DejaVu Sans', sans-serif";

function artFile(image: string) {
	for (const ext of ["svg", "png"]) {
		const file = path.resolve(`./src/assets/tools/${image}.${ext}`);
		if (fs.existsSync(file)) return file;
	}
	throw new Error(`No art for tool "${image}" in src/assets/tools/`);
}

const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Words into lines of at most `max` characters (SVG text doesn't wrap). */
function wrap(text: string, max: number) {
	const lines: string[] = [];
	for (const word of text.split(/\s+/)) {
		const last = lines.at(-1);
		if (last != null && `${last} ${word}`.length <= max) lines[lines.length - 1] = `${last} ${word}`;
		else lines.push(word);
	}
	return lines;
}

async function renderShareImage(tool: Tool) {
	const color = tool.app?.color ?? BRAND;
	const artSize = 330;

	// Black art on transparent, turned white. negate() leaves the alpha alone.
	const art = await sharp(artFile(tool.image), { density: 384 })
		.resize(artSize, artSize, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
		.ensureAlpha()
		.negate({ alpha: false })
		.png()
		.toBuffer();

	const textX = 520;
	const lines = wrap(tool.description, 32);
	const nameY = 300 - lines.length * 24;
	const description = lines
		.map((line, i) => `<text x="${textX}" y="${nameY + 78 + i * 52}" font-size="40" fill="#fff" fill-opacity="0.92">${escape(line)}</text>`)
		.join("");

	const card = `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" font-family="${FONT}">
		<rect width="${WIDTH}" height="${HEIGHT}" fill="${color}"/>
		<rect x="70" y="${(HEIGHT - 400) / 2}" width="400" height="400" rx="88" fill="#000" fill-opacity="0.12"/>
		<text x="${textX}" y="${nameY}" font-size="72" font-weight="700" fill="#fff">${escape(tool.name)}</text>
		${description}
		<text x="${textX}" y="560" font-size="30" font-weight="600" fill="#fff" fill-opacity="0.8">jeminpro.com · free, in your browser</text>
	</svg>`;

	return sharp(Buffer.from(card))
		.composite([{ input: art, left: 70 + (400 - artSize) / 2, top: (HEIGHT - artSize) / 2 }])
		.png()
		.toBuffer();
}

export const GET: APIRoute = async ({ props }) => {
	const png = await renderShareImage(props.tool as Tool);
	return new Response(new Uint8Array(png), { headers: { "Content-Type": "image/png" } });
};
