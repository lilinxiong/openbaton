import type { Hono } from "hono";
import { registerMrConfigRoutes } from "./ui-routes/mr-config.js";
import { registerMrLoadRoutes } from "./ui-routes/mr-load.js";
import { registerMrReviewRoutes } from "./ui-routes/mr-review.js";
import type { CreateMrRouteHandlerOptions } from "./ui-routes/mr-shared.js";
import {
  createUiHonoApp,
  mountHonoHandlerAsNodeRoute,
  type NodeRouteHandler,
  type UiHonoEnv,
} from "./ui-routes/shared.js";

export type {
  CreateMrRouteHandlerOptions,
  MrConfigResponse,
  ResolvedEngineSummary,
} from "./ui-routes/mr-shared.js";

/** Registers all `/api/mr/*` domain routes on an existing Hono app. */
export function registerMrRoutes(
  app: Hono<UiHonoEnv>,
  options: CreateMrRouteHandlerOptions,
): void {
  registerMrConfigRoutes(app, options);
  registerMrLoadRoutes(app, options);
  registerMrReviewRoutes(app, options);
}

/** Creates a standalone Hono router for all `/api/mr/*` endpoints. */
export function createMrRouter(options: CreateMrRouteHandlerOptions): Hono<UiHonoEnv> {
  const app = createUiHonoApp();
  registerMrRoutes(app, options);
  return app;
}

/** Creates the HTTP route handler for all `/api/mr/*` endpoints. */
export function createMrRouteHandler(options: CreateMrRouteHandlerOptions): NodeRouteHandler {
  return mountHonoHandlerAsNodeRoute("/api/mr", createMrRouter(options));
}
