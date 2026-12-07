// Railway runs the root scripts; APP picks which workspace to build or start for this service.
import { spawnSync } from "node:child_process";
const mode = process.argv[2];
const app = process.env.APP || "api";
const allowed = ["api", "admin", "captain", "customer"];
if (!allowed.includes(app)) {
  console.error(`APP must be one of: ${allowed.join(", ")}`);
  process.exit(1);
}
const result = spawnSync("npm", ["run", mode, "--workspace", `@alharam/${app}`], { stdio: "inherit", shell: true });
process.exit(result.status ?? 1);
