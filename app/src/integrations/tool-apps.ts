// Writes the service worker of each installable tool (tools with `app` in
// src/data/tools.yaml) after the build, into the tool's folder:
// dist/tools/<tool>/sw.js, from the template in ./tool-app-sw.js.
//
// It has to wait for the build: the worker precaches the tool's page and every
// file it loads, and those have content hashes in their names. It reads them
// from the built page, then from its CSS (url(...)) and JS (imports), so lazy
// chunks are cached too. The manifest and icons are pages of their own
// (src/pages/tools/[tool]/), so they also work in dev.
import type { AstroIntegration } from "astro";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { APP_ICONS, getInstallableTools, type InstallableTool } from "../utils/tools";

// Files a page may load that are worth caching. Pages (.html) are left out, and
// so is media, which the tool fetches itself when it wants it.
const CACHEABLE = /\.(?:js|mjs|css|svg|png|jpe?g|webp|avif|gif|ico|woff2?|ttf|json|webmanifest)$/i;

export default function toolApps(): AstroIntegration {
	let root = "";
	return {
		name: "tool-apps",
		hooks: {
			"astro:config:done": ({ config }) => {
				root = fileURLToPath(config.root);
			},
			"astro:build:done": async ({ dir, logger }) => {
				const outDir = fileURLToPath(dir);
				const template = await fs.readFile(path.join(root, "src/integrations/tool-app-sw.js"), "utf8");

				for (const tool of getInstallableTools()) {
					const worker = await buildWorker(outDir, tool, template);
					if (!worker) {
						logger.warn(`${tool.name}: no page at ${tool.scope}, so no service worker was written`);
						continue;
					}
					await fs.writeFile(path.join(outDir, tool.scope, "sw.js"), worker.code);
					logger.info(`${tool.scope}sw.js: ${worker.files} files precached, version ${worker.version}`);
				}
			},
		},
	};
}

async function buildWorker(outDir: string, tool: InstallableTool, template: string) {
	const pageFile = path.join(outDir, tool.scope, "index.html");
	const page = await readText(pageFile);
	if (page === null) return null;

	const appFiles = [`${tool.scope}manifest.webmanifest`, ...Object.keys(APP_ICONS).map((name) => `${tool.scope}app/${name}.png`)];
	const assets = await collectAssets(outDir, page, appFiles);

	// The version is a hash of everything precached, so any change to the page
	// or its files makes a new worker, and nothing else does.
	const hash = crypto.createHash("sha256").update(page);
	for (const url of assets) hash.update(url).update(await fs.readFile(fileFor(outDir, url)));
	const version = hash.digest("hex").slice(0, 12);

	const precache = [tool.scope, ...assets];
	const config = JSON.stringify({ scope: tool.scope, version, precache });
	return { code: template.replace('"__TOOL_APP__"', config), files: precache.length, version };
}

/** The site files the page loads, and the files those load in turn. */
async function collectAssets(outDir: string, page: string, extra: string[]) {
	const found = new Set<string>();
	const queue = [...refsInHtml(page), ...extra];

	while (queue.length) {
		const url = queue.shift()!;
		if (found.has(url) || !CACHEABLE.test(url)) continue;
		const text = await readText(fileFor(outDir, url));
		if (text === null) continue;
		found.add(url);
		if (url.endsWith(".css")) queue.push(...refsInCss(text, url));
		else if (/\.m?js$/.test(url)) queue.push(...refsInJs(text, url));
	}
	return [...found].sort();
}

function refsInHtml(html: string) {
	const refs = [...html.matchAll(/\b(?:href|src)=["']([^"']+)["']/g)].map((m) => m[1]);
	return refs.map((ref) => sitePath(ref, "/")).filter((ref): ref is string => ref !== null);
}

function refsInCss(css: string, from: string) {
	const refs = [...css.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)].map((m) => m[1]);
	return refs.map((ref) => sitePath(ref, from)).filter((ref): ref is string => ref !== null);
}

function refsInJs(js: string, from: string) {
	// Static and dynamic imports between chunks ("./x.js"), and absolute asset
	// paths. Vite may quote with backticks: a worker is new URL(`/_astro/…`).
	const imports = [...js.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["'`]([^"'`]+)["'`]/g)].map((m) => m[1]);
	const paths = [...js.matchAll(/["'`](\/_astro\/[^"'`]+)["'`]/g)].map((m) => m[1]).filter((ref) => !ref.endsWith("/"));
	return [...imports, ...paths].map((ref) => sitePath(ref, from)).filter((ref): ref is string => ref !== null);
}

/** A reference as a path on this site, or null for other sites and data: URLs. */
function sitePath(ref: string, from: string) {
	if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(ref)) return null;
	const url = new URL(ref, new URL(from, "https://site.invalid"));
	return decodeURIComponent(url.pathname);
}

function fileFor(outDir: string, url: string) {
	return path.join(outDir, ...url.split("/").filter(Boolean));
}

async function readText(file: string) {
	try {
		return await fs.readFile(file, "utf8");
	} catch {
		return null;
	}
}
