import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";

const config = loadConfig();
const app = await buildApp(config);
process.on("SIGTERM", () => {
  app.close().then(() => process.exit(0), () => process.exit(1));
});
await app.listen({ host: "0.0.0.0", port: config.port });
