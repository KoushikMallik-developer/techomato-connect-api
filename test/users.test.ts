import { describe, expect, it } from "vitest";
import { makeApp, signIn } from "./helpers.js";

const origin = "http://localhost:5173";

describe("users", async () => {
  const app = await makeApp();
  const post = (url: string, cookie: string, payload?: object) =>
    app.inject({ method: "POST", url, headers: { origin, cookie }, payload });

  it("lists users sorted by display name, needs sign-in", async () => {
    expect((await app.inject({ method: "GET", url: "/users" })).statusCode).toBe(401);
    const ana = await signIn(app, "ana@techomato.com");
    await signIn(app, "cara@techomato.com");
    await signIn(app, "ben@techomato.com");
    const res = await app.inject({ method: "GET", url: "/users", headers: { cookie: ana.cookie } });
    expect(res.json().map((u: { displayName: string }) => u.displayName)).toEqual(["Ana", "Ben", "Cara"]);
  });

  it("edits the profile, trimmed, with limits", async () => {
    const { cookie } = await signIn(app, "cara@techomato.com");
    const patch = (payload: object) => app.inject({ method: "PATCH", url: "/me", headers: { origin, cookie }, payload });
    const ok = await patch({ displayName: "  Cara C  ", title: "Dev", statusText: "busy" });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ displayName: "Cara C", title: "Dev", statusText: "busy" });
    const me = await app.inject({ method: "GET", url: "/me", headers: { cookie } });
    expect(me.json().displayName).toBe("Cara C");
    expect((await patch({ displayName: "   " })).statusCode).toBe(400);
    expect((await patch({ displayName: "x".repeat(81) })).statusCode).toBe(400);
    expect((await patch({ title: "x".repeat(101) })).statusCode).toBe(400);
    expect((await patch({ statusText: "x".repeat(101) })).statusCode).toBe(400);
  });

  it("admin deactivates and reactivates", async () => {
    const ana = await signIn(app, "ana@techomato.com");
    const ben = await signIn(app, "ben@techomato.com");
    expect((await post(`/admin/users/${ana.user.id}/deactivate`, ben.cookie)).statusCode).toBe(403);
    expect((await post(`/admin/users/${ana.user.id}/deactivate`, ana.cookie)).statusCode).toBe(400);
    expect((await post("/admin/users/9999/deactivate", ana.cookie)).statusCode).toBe(404);

    const res = await post(`/admin/users/${ben.user.id}/deactivate`, ana.cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json().deactivatedAt).not.toBeNull();
    expect(app.publishedEvents).toContainEqual({ conversationId: null, event: { type: "user.deactivated", userId: ben.user.id } });
    expect((await app.inject({ method: "GET", url: "/me", headers: { cookie: ben.cookie } })).statusCode).toBe(401);
    const login = await app.inject({ method: "POST", url: "/auth/login", headers: { origin }, payload: { email: "ben@techomato.com", password: "right-pass" } });
    expect(login.statusCode).toBe(403);
    expect(login.json().error).toBe("Your Connect account is deactivated");

    expect((await post(`/admin/users/${ben.user.id}/reactivate`, ana.cookie)).json().deactivatedAt).toBeNull();
    await signIn(app, "ben@techomato.com");
  });
});
