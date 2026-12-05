import { expect, test } from "vitest";
import { checkMailPassword } from "../src/auth/imap.js";
import { testConfig } from "./helpers.js";

const cfg = testConfig();

test("right password is ok", async () => {
  expect(await checkMailPassword(cfg.imap, "ana@techomato.com", "right-pass")).toBe("ok");
});

test("wrong password is denied", async () => {
  expect(await checkMailPassword(cfg.imap, "ana@techomato.com", "wrong")).toBe("denied");
});

test("unreachable server is unavailable", async () => {
  expect(await checkMailPassword({ ...cfg.imap, port: 1 }, "ana@techomato.com", "x")).toBe("unavailable");
}, 15_000);

test("an untrusted certificate is unavailable, not ok", async () => {
  // GreenMail's certificate is self-signed: with checking on, the password must never be sent.
  expect(await checkMailPassword({ ...cfg.imap, tls: undefined }, "ana@techomato.com", "right-pass")).toBe("unavailable");
});
