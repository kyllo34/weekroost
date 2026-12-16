import { auth } from "../../../../lib/auth";

/**
 * better-auth's endpoint surface (sign-in, sign-out, callback, ...). The
 * handler is URL-driven, so the catch-all segment plus a straight pass-through
 * is the whole integration (Next 16 Route Handlers; better-auth Next guide).
 *
 * The default instance is resolved lazily *inside* the handlers so `next
 * build` never needs a filled-in .env.
 */
export const GET = (request: Request) => auth().handler(request);
export const POST = (request: Request) => auth().handler(request);
export const PUT = (request: Request) => auth().handler(request);
export const PATCH = (request: Request) => auth().handler(request);
export const DELETE = (request: Request) => auth().handler(request);
