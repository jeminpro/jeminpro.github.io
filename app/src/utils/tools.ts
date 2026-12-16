// The tools listed in src/data/tools.yaml, for pages and for the build
// integration in src/integrations/tool-apps.ts. Kept free of astro:* imports so
// the integration can load it too.
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";

export interface ToolApp {
	/** The name under the app's icon. */
	short_name: string;
	/** Background colour of the app's icon. */
	color: string;
}

export interface Tool {
	name: string;
	/** The tool's page, ending in "/". */
	path: string;
	/** One short sentence: the card on /tools, the share image and the app manifest. */
	description: string;
	image: string;
	/** Present when the tool can be installed as an app of its own. */
	app?: ToolApp;
}

/** A tool that can be installed, with the paths its app uses. */
export interface InstallableTool extends Tool {
	app: ToolApp;
	slug: string;
	/** The app's scope and start URL, e.g. /tools/dance-rehearsal/. */
	scope: string;
}

/** Icons each app gets, served from <scope>app/<name>.png by pages/tools/[tool]/app/[icon].png.ts. */
export const APP_ICONS = {
	"icon-192": { size: 192, kind: "any" },
	"icon-512": { size: 512, kind: "any" },
	"maskable-512": { size: 512, kind: "maskable" },
	"apple-touch-icon": { size: 180, kind: "apple" },
} as const;

export type AppIconName = keyof typeof APP_ICONS;

export function getTools(): Tool[] {
	const file = path.resolve("./src/data/tools.yaml");
	const { tools } = yaml.parse(fs.readFileSync(file, "utf8")) as { tools: Tool[] };
	return tools;
}

/** The last part of the tool's path: /tools/dance-rehearsal/ gives dance-rehearsal. */
export function toolSlug(tool: Tool) {
	return tool.path.split("/").filter(Boolean).pop() ?? "";
}

export function getInstallableTools(): InstallableTool[] {
	return getTools()
		.filter((tool): tool is Tool & { app: ToolApp } => Boolean(tool.app))
		.map((tool) => {
			const slug = toolSlug(tool);
			return { ...tool, slug, scope: `/tools/${slug}/` };
		});
}

/** The tool whose page is at this pathname, with or without the trailing slash. */
export function findTool(pathname: string) {
	const normal = pathname.endsWith("/") ? pathname : `${pathname}/`;
	return getTools().find((tool) => tool.path === normal);
}

/** The installable tool whose page is at this pathname, with or without the trailing slash. */
export function findInstallableTool(pathname: string) {
	const normal = pathname.endsWith("/") ? pathname : `${pathname}/`;
	return getInstallableTools().find((tool) => tool.scope === normal);
}
