import { describe, expect, mock, test } from "bun:test";
import { createVerifyRoute } from "./verify-route";

const SERVER_URL = "https://api.example.com";
const WEB_URL = "https://app.example.com";
const VERIFY_URL = `${SERVER_URL}/api/arcade/verify`;
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;

function setup({
  user = { id: "user-1", email: "me@example.com" } as {
    id: string;
    email: string;
  } | null,
  status = "completed" as "completed" | "failed",
  error = undefined as Error | undefined,
} = {}) {
  const confirmUser = mock((_body: Record<string, unknown>) =>
    error ? Promise.reject(error) : Promise.resolve({ auth_id: "auth-1" })
  );
  const waitForCompletion = mock(() => Promise.resolve({ status }));
  const app = createVerifyRoute({
    arcadeAuth: { confirmUser, waitForCompletion } as unknown as Parameters<
      typeof createVerifyRoute
    >[0]["arcadeAuth"],
    getUser: () => Promise.resolve(user),
    serverUrl: SERVER_URL,
    webUrl: WEB_URL,
  });
  const get = (query: string) =>
    app.handle(new Request(`${VERIFY_URL}${query}`));
  const post = (
    fields: Record<string, string>,
    origin: string | null = SERVER_URL
  ) =>
    app.handle(
      new Request(VERIFY_URL, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          ...(origin === null ? {} : { origin }),
        },
        body: new URLSearchParams(fields).toString(),
      })
    );
  return { confirmUser, get, post };
}

describe("GET /api/arcade/verify", () => {
  test("shows a confirmation page without confirming", async () => {
    const { confirmUser, get } = setup();
    const response = await get("?flow_id=flow-1&flow_nonce=nonce-1");
    const html = await response.text();

    expect(response.status).toBe(HTTP_OK);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(html).toContain("me@example.com");
    expect(html).toContain('name="flow_id" value="flow-1"');
    expect(html).toContain('name="flow_nonce" value="nonce-1"');
    expect(html).toContain(`href="${WEB_URL}/dashboard"`);
    expect(confirmUser).not.toHaveBeenCalled();
  });

  test("can't be framed by other sites", async () => {
    const response = await setup().get("?flow_id=flow-1");
    expect(response.headers.get("content-security-policy")).toBe(
      "frame-ancestors 'none'"
    );
    expect(response.headers.get("x-frame-options")).toBe("DENY");
  });

  test("escapes query parameters", async () => {
    const payload = encodeURIComponent('"><script>alert(1)</script>');
    const response = await setup().get(
      `?flow_id=${payload}&flow_nonce=${payload}`
    );
    expect(await response.text()).not.toContain("<script>");
  });

  test("requires flow_id and a session", async () => {
    expect((await setup().get("")).status).toBe(HTTP_BAD_REQUEST);
    expect((await setup({ user: null }).get("?flow_id=f")).status).toBe(
      HTTP_UNAUTHORIZED
    );
  });
});

describe("POST /api/arcade/verify", () => {
  test("confirms with the nonce and the session's user", async () => {
    const { confirmUser, post } = setup();
    const response = await post({
      flow_id: "flow-1",
      flow_nonce: "nonce-1",
      user_id: "someone-else",
    });

    expect(response.status).toBe(HTTP_OK);
    expect(await response.text()).toContain("Authorization Successful");
    expect(confirmUser.mock.calls).toEqual([
      [{ flow_id: "flow-1", flow_nonce: "nonce-1", user_id: "user-1" }],
    ]);
  });

  test("always includes flow_nonce", async () => {
    const { confirmUser, post } = setup();
    await post({ flow_id: "flow-1" });
    expect(confirmUser.mock.calls).toEqual([
      [{ flow_id: "flow-1", flow_nonce: "", user_id: "user-1" }],
    ]);
  });

  test.each([null, "null", "https://other.example", WEB_URL])(
    "rejects origin %p",
    async (origin) => {
      const { confirmUser, post } = setup();
      const response = await post({ flow_id: "flow-1" }, origin);
      expect(response.status).toBe(HTTP_FORBIDDEN);
      expect(confirmUser).not.toHaveBeenCalled();
    }
  );

  test("requires flow_id and a session", async () => {
    const signedOut = setup({ user: null });
    expect((await signedOut.post({ flow_id: "f" })).status).toBe(
      HTTP_UNAUTHORIZED
    );
    expect(signedOut.confirmUser).not.toHaveBeenCalled();
    expect((await setup().post({})).status).toBe(HTTP_BAD_REQUEST);
  });

  test("reports failures and escapes Arcade's error message", async () => {
    const error = Object.assign(new Error("<img src=x>"), {
      status: HTTP_FORBIDDEN,
    });
    const response = await setup({ error }).post({ flow_id: "flow-1" });
    expect(response.status).toBe(HTTP_FORBIDDEN);
    expect(await response.text()).toContain("&lt;img src=x&gt;");

    const failed = await setup({ status: "failed" }).post({ flow_id: "f" });
    expect(failed.status).toBe(HTTP_BAD_REQUEST);
  });
});
