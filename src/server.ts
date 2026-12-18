import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";

const config = loadConfig();
const app = await buildApp(config);
if (!config.fcm) app.log.warn("FCM_SERVICE_ACCOUNT_BASE64 is not set: the Android app gets no notifications while closed");
process.on("SIGTERM", () => {
  app.close().then(() => process.exit(0), () => process.exit(1));
});
await app.listen({ host: "0.0.0.0", port: config.port });
