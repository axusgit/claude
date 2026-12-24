import Fastify from "fastify";
import { config } from "./config.js";
import { migrate } from "./db.js";
import { routes } from "./routes.js";
import { registerStatic } from "./static.js";
import { startCollectors } from "./collectors/index.js";
import { startDigestScheduler } from "./digest.js";
import { startNotifier } from "./notify.js";

async function main() {
  const app = Fastify({ logger: { level: "warn" }, trustProxy: true, bodyLimit: 1024 * 1024 });
  await app.register(routes);
  registerStatic(app, config.frontendDir);

  await migrate();
  await startCollectors();
  if (config.collectorsEnabled) {
    startDigestScheduler();
    startNotifier();
  }
  await app.listen({ host: "0.0.0.0", port: config.port });
  console.log(`Axus Monitoring System listening on :${config.port}`);
}

main().catch((err) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});
