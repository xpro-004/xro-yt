/**
 * Vercel serverless entry point. One Vercel project ("system") serves the whole
 * app; each request is dispatched inside `src/sandbox.ts` to one of four
 * isolated subsystems (`sandbox-0`..`sandbox-3`), each with its own egress
 * proxy/IP, visitor token, player cache and failover circuit.
 *
 * `src/index.ts` does not call app.listen() when imported here, so no port is
 * bound inside the serverless runtime.
 */
import app from "../dist/index.js";

export default function handler(req, res) {
  return app(req, res);
}
