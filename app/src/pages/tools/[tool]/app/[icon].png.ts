// The home-screen icons of each installable tool (see src/data/tools.yaml), made
// from the tool's black-on-transparent art in src/assets/tools/: the art in white
// on the tool's colour.
//
//   any       rounded square, for desktop and the install dialog
//   maskable  full bleed with the art inside the safe zone, for Android to crop
//   apple     full bleed square, which iOS rounds itself
import type { APIRoute, GetStaticPaths } from "astro";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { APP_ICONS, getInstallableTools, type AppIconName, type InstallableTool } from "../../../../utils/tools";

export const getStaticPaths = (() =>
	getInstallableTools().flatMap((tool) =>
		(Object.keys(APP_ICONS) as AppIconName[]).map((icon) => ({
			params: { tool: tool.slug, icon },
			props: { tool },
		})),
	)) satisfies GetStaticPaths;

// How much of the icon the art may fill, by kind. Maskable icons keep to the
// middle so any mask shape (circle, squircle) leaves the art whole.
const ART_SCALE = { any: 0.62, maskable: 0.54, apple: 0.64 } as const;

function artFile(image: string) {
	for (const ext of ["svg", "png"]) {
		const file = path.resolve(`./src/assets/tools/${image}.${ext}`);
		if (fs.existsSync(file)) return file;
	}
	throw new Error(`No art for tool icon "${image}" in src/assets/tools/`);
}

async function renderIcon(tool: InstallableTool, name: AppIconName) {
	const { size, kind } = APP_ICONS[name];
	const box = Math.round(size * ART_SCALE[kind]);

	// Black art on transparent, turned white. negate() leaves the alpha alone.
	const art = await sharp(artFile(tool.image), { density: 384 })
		.resize(box, box, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
		.ensureAlpha()
		.negate({ alpha: false })
		.png()
		.toBuffer();

	const radius = kind === "any" ? Math.round(size * 0.22) : 0;
	const background = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><rect width="${size}" height="${size}" rx="${radius}" fill="${tool.app.color}"/></svg>`;

	return sharp(Buffer.from(background))
		.composite([{ input: art, gravity: "center" }])
		.png()
		.toBuffer();
}

export const GET: APIRoute = async ({ params, props }) => {
	const png = await renderIcon(props.tool as InstallableTool, params.icon as AppIconName);
	return new Response(new Uint8Array(png), { headers: { "Content-Type": "image/png" } });
};
