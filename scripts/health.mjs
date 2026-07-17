/** Quick health check without npx (loads compiled dist via tsx from project). */
import { checkCursorHealth } from "../src/agent-runner.ts";

const health = await checkCursorHealth();
console.log(JSON.stringify(health, null, 2));
process.exit(health.ok ? 0 : 1);
