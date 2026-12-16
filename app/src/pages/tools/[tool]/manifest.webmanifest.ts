// The web app manifest of each installable tool (see src/data/tools.yaml). Its
// id and scope are the tool's own folder, so each tool installs as a separate
// app, and only the tool's page links to it (layouts/ToolLayout.astro).
import type { APIRoute, GetStaticPaths } from "astro";
import { APP_ICONS, getInstallableTools, type AppIconName, type InstallableTool } from "../../../utils/tools";

export const getStaticPaths = (() =>
	getInstallableTools().map((tool) => ({ params: { tool: tool.slug }, props: { tool } }))) satisfies GetStaticPaths;

// The site's light page and bar colours (styles/global.css). The page changes
// theme-color to match a dark theme while it runs.
const PAGE_BG = "#fdfcfb";

export const GET: APIRoute = ({ props }) => {
	const tool = props.tool as InstallableTool;
	const icon = (name: AppIconName, purpose: "any" | "maskable") => ({
		src: `${tool.scope}app/${name}.png`,
		sizes: `${APP_ICONS[name].size}x${APP_ICONS[name].size}`,
		type: "image/png",
		purpose,
	});

	const manifest = {
		id: tool.scope,
		name: tool.name,
		short_name: tool.app.short_name,
		description: tool.description,
		start_url: tool.scope,
		scope: tool.scope,
		display: "standalone",
		background_color: PAGE_BG,
		theme_color: PAGE_BG,
		lang: "en",
		icons: [icon("icon-192", "any"), icon("icon-512", "any"), icon("maskable-512", "maskable")],
	};

	return new Response(JSON.stringify(manifest, null, 2), {
		headers: { "Content-Type": "application/manifest+json" },
	});
};
