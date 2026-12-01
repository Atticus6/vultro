import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "play",
		compatibilityDate: "2026-11-23",
		entrypoint,
		env: {
			WORLD: bindings.text("World"),
		},
	},
});
