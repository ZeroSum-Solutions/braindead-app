import { deferredJsonBody, idempotencyKey as key, jsonBody as body, pid, routes } from "./request.js";

export const bookingRoutes = routes([
  ["get", "/slots", (c) => c.var.session.findSlots(c.req.query())],
  ["get", "/resources", async (c) => ({ items: await c.var.session.listResources() })],
  ["get", "/pages", async (c) => ({ items: await c.var.session.listBookingPages() })],
  ["put", "/pages/:id", async (c) => c.var.session.updateBookingPage(pid(c), await deferredJsonBody(c), key(c))],
  ["get", "/bookings", (c) => c.var.session.listBookings(c.req.query())],
  ["post", "/bookings", async (c) => c.var.session.createBooking(await body(c), key(c)), 201],
  ["get", "/bookings/:id", (c) => c.var.session.getBooking(pid(c))],
  ["post", "/bookings/:id/contact/link", async (c) => c.var.session.linkBookingContact(pid(c), await body(c), key(c))],
  ["post", "/bookings/:id/contact/unlink", async (c) => c.var.session.unlinkBookingContact(pid(c), await body(c), key(c))],
  ["post", "/bookings/:id/cancel", async (c) => c.var.session.cancelBooking(pid(c), await body(c), key(c))],
  ["post", "/bookings/:id/outcome", async (c) => c.var.session.setBookingOutcome(pid(c), await body(c), key(c))],
]);
