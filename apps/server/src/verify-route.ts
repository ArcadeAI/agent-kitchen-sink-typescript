import type Arcade from "@gmail-agents/arcade";
import { escapeHTML } from "bun";
import { Elysia } from "elysia";
import { HttpStatus } from "./constants";

const VERIFY_PATH = "/api/arcade/verify";
const SUCCESS_REDIRECT_DELAY_MS = 1000;
const ERROR_REDIRECT_DELAY_MS = 2000;

type VerifyRouteOptions = {
  arcadeAuth: Pick<
    (typeof Arcade)["auth"],
    "confirmUser" | "waitForCompletion"
  >;
  /** Resolves the signed-in user from the request's session cookie. */
  getUser: (headers: Headers) => Promise<{ id: string; email: string } | null>;
  /** Public URL of this server. Defaults to the URL of each request. */
  serverUrl?: string;
  /** URL of the web app. */
  webUrl: string;
};

function renderPage(title: string, content: string, script = ""): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
</head>
<body>
  <div style="font-family: sans-serif; text-align: center; padding: 50px;">
    <h1>${title}</h1>
    ${content}
  </div>
  ${script}
</body>
</html>`;
}

/** Closes the tab, or goes to the dashboard if the browser blocks that. */
function closeTabScript(dashboardUrl: string, delayMs: number): string {
  return `<script>
    window.close();
    setTimeout(() => {
      if (!document.hidden) {
        window.location.href = ${JSON.stringify(dashboardUrl)};
      }
    }, ${delayMs});
  </script>`;
}

function getStringField(source: unknown, name: string): string {
  if (typeof source !== "object" || source === null) {
    return "";
  }
  const value = (source as Record<string, unknown>)[name];
  return typeof value === "string" ? value : "";
}

function getErrorStatus(error: unknown): number {
  if (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    typeof error.status === "number"
  ) {
    return error.status;
  }
  return HttpStatus.BAD_REQUEST;
}

/**
 * Arcade's custom user verifier.
 *
 * Arcade sends the user here with a flow_id and a flow_nonce. The GET shows a
 * confirmation page, and submitting its form confirms the flow with a POST.
 */
export function createVerifyRoute({
  arcadeAuth,
  getUser,
  serverUrl,
  webUrl,
}: VerifyRouteOptions) {
  const dashboardUrl = `${webUrl}/dashboard`;

  const signInPage = () =>
    renderPage(
      "Sign in to continue",
      `<p><a href="${escapeHTML(`${webUrl}/login`)}" target="_blank" rel="noopener noreferrer">Sign in</a>, then come back to this tab and reload it.</p>`
    );

  return new Elysia()
    .onBeforeHandle(({ set }) => {
      set.headers["content-type"] = "text/html; charset=utf-8";
      set.headers["cache-control"] = "no-store";
      // This page is only meant to be opened in its own tab
      set.headers["content-security-policy"] = "frame-ancestors 'none'";
      set.headers["x-frame-options"] = "DENY";
      // Don't use "no-referrer": browsers would then send "Origin: null" with
      // the form.
      set.headers["referrer-policy"] = "same-origin";
    })
    .get(VERIFY_PATH, async ({ query, request, set }) => {
      const flowId = getStringField(query, "flow_id");
      if (!flowId) {
        set.status = HttpStatus.BAD_REQUEST;
        return renderPage(
          "Authorization Error",
          "<p>Missing required parameter: flow_id</p>"
        );
      }

      const user = await getUser(request.headers);
      if (!user) {
        set.status = HttpStatus.UNAUTHORIZED;
        return signInPage();
      }

      const flowNonce = getStringField(query, "flow_nonce");
      return renderPage(
        "Connect this account?",
        `<p>You are signed in as <strong>${escapeHTML(user.email)}</strong></p>
    <p>The external account you just authorized will be connected to this user.
      Only continue if you started this yourself. If someone sent you this link, cancel.</p>
    <form method="post" action="${VERIFY_PATH}">
      <input type="hidden" name="flow_id" value="${escapeHTML(flowId)}">
      <input type="hidden" name="flow_nonce" value="${escapeHTML(flowNonce)}">
      <button type="submit">Connect</button>
      <a href="${escapeHTML(dashboardUrl)}">Cancel</a>
    </form>`
      );
    })
    .post(VERIFY_PATH, async ({ body, request, set }) => {
      // Only accept the form served by the GET above
      const expectedOrigin = new URL(serverUrl || request.url).origin;
      if (request.headers.get("origin") !== expectedOrigin) {
        set.status = HttpStatus.FORBIDDEN;
        return renderPage(
          "Authorization Error",
          "<p>This request came from another site.</p>"
        );
      }

      const flowId = getStringField(body, "flow_id");
      if (!flowId) {
        set.status = HttpStatus.BAD_REQUEST;
        return renderPage(
          "Authorization Error",
          "<p>Missing required parameter: flow_id</p>"
        );
      }

      // The user ID always comes from the session
      const user = await getUser(request.headers);
      if (!user) {
        set.status = HttpStatus.UNAUTHORIZED;
        return signInPage();
      }

      // Always include flow_nonce. The SDK types don't have it yet, but the SDK
      // sends the body as is.
      const confirmation = {
        flow_id: flowId,
        flow_nonce: getStringField(body, "flow_nonce"),
        user_id: user.id,
      };

      try {
        const { auth_id } = await arcadeAuth.confirmUser(confirmation);
        // Wait for completion to ensure the auth flow is fully processed
        const { status } = await arcadeAuth.waitForCompletion(auth_id);

        if (status !== "completed") {
          set.status = HttpStatus.BAD_REQUEST;
          return renderPage(
            "Authorization Failed",
            `<p>Something went wrong. Please try again.</p>
    <p>Status: ${escapeHTML(String(status))}</p>`,
            closeTabScript(dashboardUrl, ERROR_REDIRECT_DELAY_MS)
          );
        }

        return renderPage(
          "Authorization Successful!",
          "<p>You can close this tab and return to your chat.</p>",
          closeTabScript(dashboardUrl, SUCCESS_REDIRECT_DELAY_MS)
        );
      } catch (error: unknown) {
        set.status = getErrorStatus(error);
        const message =
          error instanceof Error
            ? error.message
            : "Failed to verify the request";
        return renderPage(
          "Authorization Error",
          `<p>${escapeHTML(message)}</p>`,
          closeTabScript(dashboardUrl, ERROR_REDIRECT_DELAY_MS)
        );
      }
    });
}
