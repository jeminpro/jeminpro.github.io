// Light / dark switch for every [data-theme-toggle] button. The theme is applied
// before paint by the inline script in BaseHead.astro; this only flips and saves it.
export function bindThemeToggles(root = document) {
	root.querySelectorAll("[data-theme-toggle]").forEach((toggle) => {
		toggle.addEventListener("click", () => {
			const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
			document.documentElement.dataset.theme = next;
			try {
				localStorage.setItem("theme", next);
			} catch (e) {
				/* localStorage unavailable */
			}
		});
	});
}
