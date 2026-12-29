import "dotenv/config";
import { cors } from "@elysiajs/cors";
import arcadeClient from "@gmail-agents/arcade";
import { auth } from "@gmail-agents/auth";
import { Elysia } from "elysia";
import { agentsRoute } from "./agents-route";
import { HttpStatus } from "./constants";
import { createVerifyRoute } from "./verify-route";

const app = new Elysia()
  .use(
    cors({
      origin: process.env.CORS_ORIGIN || "",
      methods: ["GET", "POST", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization"],
      credentials: true,
    })
  )
  .use(agentsRoute)
  .all("/api/auth/*", (context) => {
    const { request, status } = context;
    if (["POST", "GET"].includes(request.method)) {
      return auth.handler(request);
    }
    return status(HttpStatus.METHOD_NOT_ALLOWED);
  })
  .use(
    createVerifyRoute({
      arcadeAuth: arcadeClient.auth,
      getUser: async (headers) => {
        const session = await auth.api.getSession({ headers });
        return session?.user ?? null;
      },
      serverUrl: process.env.BETTER_AUTH_URL,
      webUrl: process.env.CORS_ORIGIN || "http://localhost:3001",
    })
  )
  .get("/", () => "OK");

export type App = typeof app;
export { app };
