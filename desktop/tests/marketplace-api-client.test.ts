import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMarketplaceApiClient, MARKETPLACE_API_HOST } from "../src/renderer/state/marketplace-api-client";

describe("MarketplaceApiClient", () => {
  const HOST = "https://api.test";
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  it("fetches /stats without auth", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ plugins: {}, themes: {} })));
    const client = createMarketplaceApiClient({ host: HOST, getToken: () => null });
    const stats = await client.getStats();
    expect(fetchMock).toHaveBeenCalledWith(`${HOST}/stats`, expect.objectContaining({ method: "GET" }));
    expect(stats).toEqual({ plugins: {}, themes: {} });
  });

  it("attaches Bearer token to authenticated endpoints", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true })));
    const client = createMarketplaceApiClient({ host: HOST, getToken: () => "TOKEN" });
    await client.postInstall("foo:bar");
    expect(fetchMock).toHaveBeenCalledWith(
      `${HOST}/installs`,
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer TOKEN" }),
      })
    );
  });

  it("words a request that never arrived in plain words, and leaves a cancel alone", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    const client = createMarketplaceApiClient({ host: HOST, getToken: () => "T" });
    await expect(client.postInstall("foo")).rejects.toMatchObject({ status: 0, message: "Couldn't reach YouCoded's server." });

    const stop = new AbortController();
    stop.abort();
    fetchMock.mockRejectedValueOnce(Object.assign(new Error("aborted"), { name: "AbortError" }));
    await expect(client.listComments("foo", stop.signal)).rejects.toMatchObject({ name: "AbortError" });
  });

  it("throws typed error on 401", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ message: "invalid token" }), { status: 401 }));
    const client = createMarketplaceApiClient({ host: HOST, getToken: () => "BAD" });
    await expect(client.postInstall("foo")).rejects.toMatchObject({ status: 401 });
  });

  it("throws typed error on 403 install-gate", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ message: "must install plugin before rating" }), { status: 403 }));
    const client = createMarketplaceApiClient({ host: HOST, getToken: () => "T" });
    await expect(client.postComment({ plugin_id: "x", text: "hi" })).rejects.toMatchObject({ status: 403 });
  });

  it("starts device-code flow unauthenticated", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      device_code: "d", user_code: "U", auth_url: "http://example", expires_in: 900,
    })));
    const client = createMarketplaceApiClient({ host: HOST, getToken: () => null });
    const out = await client.authStart();
    expect(out.device_code).toBe("d");
  });

  it("polls without auth", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ status: "pending" }), { status: 202 }));
    const client = createMarketplaceApiClient({ host: HOST, getToken: () => null });
    const out = await client.authPoll("d");
    expect(out.status).toBe("pending");
  });

  // Profile/handle/account/logout endpoints; nested to share the outer fetchMock setup.
  describe("account endpoints", () => {
    it("updateProfile PATCHes /auth/profile with auth", async () => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ display_name: "New Name" })));
      const client = createMarketplaceApiClient({ host: HOST, getToken: () => "TOKEN" });
      const out = await client.updateProfile("New Name");

      expect(out).toEqual({ display_name: "New Name" });
      expect(fetchMock).toHaveBeenCalledWith(
        `${HOST}/auth/profile`,
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ display_name: "New Name" }),
          headers: expect.objectContaining({ Authorization: "Bearer TOKEN" }),
        })
      );
    });

    it("setHandle PUTs /auth/handle with auth", async () => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ handle: "destin" })));
      const client = createMarketplaceApiClient({ host: HOST, getToken: () => "TOKEN" });
      const out = await client.setHandle("Destin");

      expect(out).toEqual({ handle: "destin" });
      expect(fetchMock).toHaveBeenCalledWith(
        `${HOST}/auth/handle`,
        expect.objectContaining({
          method: "PUT",
          body: JSON.stringify({ handle: "Destin" }),
          headers: expect.objectContaining({ Authorization: "Bearer TOKEN" }),
        })
      );
    });

    it("deleteAccount DELETEs /auth/account with auth", async () => {
      // 204 No Content — empty body; the void method must not throw on an empty response.
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
      const client = createMarketplaceApiClient({ host: HOST, getToken: () => "TOKEN" });
      await expect(client.deleteAccount()).resolves.toBeUndefined();

      expect(fetchMock).toHaveBeenCalledWith(
        `${HOST}/auth/account`,
        expect.objectContaining({
          method: "DELETE",
          headers: expect.objectContaining({ Authorization: "Bearer TOKEN" }),
        })
      );
    });

    it("logout POSTs /auth/logout with auth", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
      const client = createMarketplaceApiClient({ host: HOST, getToken: () => "TOKEN" });
      await expect(client.logout()).resolves.toBeUndefined();

      expect(fetchMock).toHaveBeenCalledWith(
        `${HOST}/auth/logout`,
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({ Authorization: "Bearer TOKEN" }),
        })
      );
    });

    it("surfaces the JSON `{ error }` shape (Worker app.onError 500)", async () => {
      // Worker JSON 500s use { ok: false, error } (app.onError), not { message }.
      // Regression guard so those don't reach the UI with a blank message.
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false, error: "AE SQL failed" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        })
      );
      const client = createMarketplaceApiClient({ host: HOST, getToken: () => "TOKEN" });
      await expect(client.updateProfile("x")).rejects.toMatchObject({
        status: 500,
        message: "AE SQL failed",
      });
    });

    it("surfaces text/plain error bodies (Hono HTTPException shape)", async () => {
      // The Worker's 400/409s are plain-text bodies, not JSON {message}.
      // Regression guard for the blank-error-message bug: res.statusText is empty
      // over HTTP/2 on Cloudflare, so the client must read the raw text body.
      fetchMock.mockResolvedValueOnce(
        new Response("that handle is taken", { status: 409, headers: { "content-type": "text/plain" } })
      );
      const client = createMarketplaceApiClient({ host: HOST, getToken: () => "TOKEN" });
      await expect(client.setHandle("taken")).rejects.toMatchObject({
        status: 409,
        message: "that handle is taken",
      });
    });
  });
});

// Pins the Worker's custom domain: the workers.dev address still answers, so a drift would silently bypass the cache.
describe("marketplace Worker host", () => {
  it("MARKETPLACE_API_HOST points at the custom domain, not the workers.dev address", () => {
    expect(MARKETPLACE_API_HOST).toBe("https://api.youcoded.ai");
  });
});
