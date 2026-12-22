import { defineComponent } from "convex/server";

import notes from "./components/notes/convex.config";

/**
 * Build-time definition of the Counter component.
 *
 * The directory convention matches Convex components:
 * - convex.config.ts sits in the component root;
 * - the implementation lives in the adjacent convex/ directory.
 */
const counter = defineComponent("counter");
// The CLI resolves sub-components recursively and generates
// `components.counter.notes.notes.*` in convex/_generated/api.ts.
counter.use(notes);

export default counter;
