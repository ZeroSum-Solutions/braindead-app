import { routes } from "./request.js";

export const homeRoutes = routes([["get", "/results", (c) => c.var.session.homeResults(c.req.query())]]);
