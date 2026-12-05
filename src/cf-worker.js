import { DurableObject } from "cloudflare:workers";
import {
  markCloudflareWorkerRuntime,
  syncProcessEnvFromWorkerEnv,
} from "../utils/runtime.js";

markCloudflareWorkerRuntime();

const INTERNAL_PORT = 8787;

const DEFAULT_CORS_ORIGINS = [
  "http://localhost:5173",
  "http://localhost:5174",
  "http://localhost:5175",
  "https://zusko.in",
  "https://www.zusko.in",
  "https://rider.zusko.in",
  "https://zusko-rider.pages.dev",
  "https://admin.zusko.in",
  "https://business.zusko.in",
  "https://adminzusko.vercel.app",
  "https://zusko-admin-api.zusko.workers.dev",
];

function isOriginAllowed(origin, env) {
  if (!origin) return false;
  const normalized = String(origin).trim().replace(/\/+$/, "").toLowerCase();
  const extra = String(env?.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, "").toLowerCase())
    .filter(Boolean);
  const allowed = new Set([
    ...DEFAULT_CORS_ORIGINS.map((o) => o.toLowerCase()),
    ...extra,
  ]);
  return allowed.has(normalized);
}

function buildCorsPreflightResponse(origin, env) {
  const headers = new Headers();
  if (origin && isOriginAllowed(origin, env)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Vary", "Origin");
    headers.set("Access-Control-Allow-Credentials", "true");
    headers.set("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
    headers.set(
      "Access-Control-Allow-Headers",
      "Content-Type,Authorization,X-CSRF-Token,Idempotency-Key"
    );
    headers.set("Access-Control-Max-Age", "86400");
  }
  return new Response(null, { status: 204, headers });
}

function attachCorsToResponse(response, origin, env) {
  if (!origin || !isOriginAllowed(origin, env)) {
    return response;
  }
  if (response.headers.get("Access-Control-Allow-Origin")) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Vary", "Origin");
  headers.set("Access-Control-Allow-Credentials", "true");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export class ZuskoAdminBackendDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    markCloudflareWorkerRuntime();
    syncProcessEnvFromWorkerEnv(env);

    this.bootPromise = null;
    this.handleAsNodeRequest = null;
    this.connectWithRetry = null;
    this.mongoose = null;
  }

  async ensureBootstrapped() {
    if (this.handleAsNodeRequest) return;
    if (this.bootPromise) return this.bootPromise;

    this.bootPromise = this.ctx.blockConcurrencyWhile(async () => {
      if (this.handleAsNodeRequest) return;

      markCloudflareWorkerRuntime();
      syncProcessEnvFromWorkerEnv(this.env);

      const [{ default: http }, cfNodeMod, serverMod, mongooseMod] =
        await Promise.all([
          import("node:http"),
          import("cloudflare:node"),
          import("../Server.js"),
          import("mongoose"),
        ]);

      this.connectWithRetry = serverMod.connectWithRetry;
      this.mongoose = mongooseMod.default;

      try {
        await serverMod.connectWithRetry(null, 2, 400);
      } catch (err) {
        console.warn(
          "[ZuskoAdminBackendDO] Initial MongoDB connect deferred:",
          err?.message || err
        );
      }

      serverMod.initRedis();

      const httpServer = http.createServer(serverMod.app);
      try {
        serverMod.initSocket(httpServer);
      } catch (socketErr) {
        console.warn(
          "[ZuskoAdminBackendDO] Socket initialization skipped:",
          socketErr?.message || socketErr
        );
      }

      await new Promise((resolve) => {
        httpServer.listen(INTERNAL_PORT, resolve);
      });

      this.httpServer = httpServer;
      this.handleAsNodeRequest = cfNodeMod.handleAsNodeRequest;
    });

    try {
      await this.bootPromise;
    } catch (err) {
      this.bootPromise = null;
      throw err;
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");

    if (request.method === "OPTIONS") {
      return buildCorsPreflightResponse(origin, this.env);
    }

    try {
      await this.ensureBootstrapped();
      syncProcessEnvFromWorkerEnv(this.env);

      if (
        url.pathname !== "/healthz" &&
        this.mongoose?.connection?.readyState !== 1 &&
        this.connectWithRetry
      ) {
        await this.connectWithRetry(null, 2, 300).catch((err) => {
          console.warn(
            "[ZuskoAdminBackendDO] Request-time MongoDB reconnect failed:",
            err?.message || err
          );
        });
      }

      const doExecContext = {
        waitUntil: (promise) => this.ctx.waitUntil(promise),
        passThroughOnException: () => {},
      };

      const res = await this.handleAsNodeRequest(
        { port: INTERNAL_PORT },
        request,
        this.env,
        doExecContext
      );

      return attachCorsToResponse(res, origin, this.env);
    } catch (err) {
      console.error("[ZuskoAdminBackendDO] Unhandled fetch error:", err?.message || err);
      const errRes = new Response(
        JSON.stringify({
          success: false,
          message: "Temporary server error. Please retry.",
        }),
        {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }
      );
      return attachCorsToResponse(errRes, origin, this.env);
    }
  }
}

export default {
  async fetch(request, env) {
    markCloudflareWorkerRuntime();
    syncProcessEnvFromWorkerEnv(env);
    const singletonId = env.ZUSKO_ADMIN_DO.idFromName("zusko-admin-api-primary-v1");
    const stub = env.ZUSKO_ADMIN_DO.get(singletonId);
    return stub.fetch(request);
  },
};
