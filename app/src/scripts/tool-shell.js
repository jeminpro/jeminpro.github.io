// The bar at the top of a tool page (layouts/ToolLayout.astro).
//
// By default its back arrow is a plain link to /tools. A tool with pages of its
// own (a list, then one item) calls setSubPage() when it opens one, so the back
// arrow and the tool's name in the breadcrumb go up to the tool's first page
// instead of leaving the tool.

/**
 * onHome, if given, is for the tool name in the breadcrumb when it should go
 * somewhere other than the back arrow (say, from a help page opened over an item).
 * @returns {{ setSubPage(sub: null | { backLabel: string, onBack: () => void, onHome?: () => void }): void }}
 */
export function toolShell() {
	const shell = document.querySelector("[data-tool-shell]");
	const back = shell?.querySelector("[data-tool-back]");
	const home = shell?.querySelector("[data-tool-home]");
	if (!shell || !back || !home) return { setSubPage() {} };

	const exit = { href: back.getAttribute("href"), label: back.getAttribute("aria-label") };
	let onBack = null;
	let onHome = null;

	const handle = (getHandler) => (event) => {
		const handler = getHandler();
		// Leave new-tab clicks alone; they open the tool's first page.
		if (!handler || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
		event.preventDefault();
		handler();
	};
	back.addEventListener("click", handle(() => onBack));
	home.addEventListener("click", handle(() => onHome));

	return {
		setSubPage(sub) {
			onBack = sub?.onBack ?? null;
			onHome = sub?.onHome ?? onBack;
			const label = sub ? `Back to ${sub.backLabel}` : exit.label;
			back.setAttribute("href", sub ? home.getAttribute("href") : exit.href);
			back.setAttribute("aria-label", label);
			back.title = label;
			shell.classList.toggle("has-subpage", Boolean(sub));
			if (sub) home.removeAttribute("aria-current");
			else home.setAttribute("aria-current", "page");
		},
	};
}
