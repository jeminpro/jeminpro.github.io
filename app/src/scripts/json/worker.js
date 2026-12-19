// Parse worker: everything that reads or rewrites the whole text runs here
// (see ops.js), so a big file never freezes the page.
//   { id, op, text, ...options }  →  { id, ...result }  or  { id, failed: message }
// A parse result's typed arrays are transferred, not copied.
import { transferables } from "./core.js";
import { run } from "./ops.js";

self.onmessage = (event) => {
	const { id, op } = event.data;
	try {
		const result = run(event.data);
		const transfer = op === "parse" ? transferables(result) : [];
		self.postMessage({ id, ...result }, transfer);
	} catch (error) {
		self.postMessage({ id, failed: error?.message ?? String(error) });
	}
};
