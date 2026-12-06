import { execSync, spawn } from "node:child_process";
import { once } from "node:events";
import { expect, test } from "vitest";

const PORT = 3917;

test("built server starts, answers /health and exits cleanly on SIGTERM", async () => {
  execSync("npm run build", { stdio: "pipe", shell: process.platform === "win32" ? "cmd.exe" : "/bin/sh" });
  const child = spawn(process.execPath, ["dist/server.js"], {
    stdio: "ignore",
    env: {
      ...process.env,
      PORT: String(PORT),
      DATABASE_URL: "postgres://postgres:postgres@localhost:54320/connect_test",
      REDIS_URL: "redis://localhost:56379/15",
      WEB_ORIGIN: "http://localhost:5173",
      MAIL_IMAP_HOST: "localhost",
    },
  });
  const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  try {
    let status = 0;
    for (const start = Date.now(); status !== 200 && Date.now() - start < 10_000; ) {
      status = await fetch(`http://127.0.0.1:${PORT}/health`).then((r) => r.status, () => 0);
      if (status !== 200) await new Promise((r) => setTimeout(r, 200));
    }
    expect(status).toBe(200);
    child.kill("SIGTERM");
    const [code, signal] = await Promise.race([exited, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("no exit within 5 s")), 5_000))]);
    // On Windows kill("SIGTERM") terminates the process without running handlers, so only a clean kill can be asserted.
    if (process.platform === "win32") expect(signal).toBe("SIGTERM");
    else expect(code).toBe(0);
  } finally {
    child.kill("SIGKILL");
  }
}, 30_000);
