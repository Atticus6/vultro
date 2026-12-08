import { defineApp } from "convex/server";
import workflow from "@convex-dev/workflow/convex.config";
import auth from "@convex-dev/auth/convex.config.js";
import authPassword from "@convex-dev/auth/components/password/convex.config.js";
import authUsername from "@convex-dev/auth/components/username/convex.config.js";
import counter from "../components/counter/convex.config";

/**
 * Application-level component configuration.
 *
 * The CLI statically parses the `.use(...)` calls here and generates
 * `node_modules/.vultro/components.manifest.json`, which the entry uses to build
 * the runtime registration object.
 */
const app = defineApp();
app.use(counter);
// Official Workflow component (it mounts its own workpool sub-component).
app.use(workflow);
// Official Convex Auth components: core handles sessions, while
// password / username are the two sub-components the
// username+password sign-in method depends on.
app.use(auth);
app.use(authPassword);
app.use(authUsername);

export default app;
