import { ImapFlow } from "imapflow";
import type { Config } from "../config.js";

const TIMEOUT_MS = 10_000;

/** Checks a mailbox password with an IMAPS LOGIN. The password is only passed to the server, never kept or logged. */
export async function checkMailPassword(imap: Config["imap"], email: string, password: string): Promise<"ok" | "denied" | "unavailable"> {
  const client = new ImapFlow({
    host: imap.host,
    port: imap.port,
    secure: true,
    tls: imap.tls,
    auth: { user: email, pass: password },
    logger: false,
    verifyOnly: true, // LOGIN, then LOGOUT
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: TIMEOUT_MS,
  });
  client.on("error", () => {}); // failures surface through connect(); an unhandled 'error' event would crash the process
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      client.connect(),
      new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("timeout")), TIMEOUT_MS))),
    ]);
    return "ok";
  } catch (err) {
    return (err as { authenticationFailed?: boolean }).authenticationFailed ? "denied" : "unavailable";
  } finally {
    clearTimeout(timer);
    client.close();
  }
}
