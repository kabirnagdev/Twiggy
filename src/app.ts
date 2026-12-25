import Fastify from "fastify";
import { runtimeApp, serverOptions } from "./factory.ts";

// Vercel detects Fastify by its direct import in this entry point.
const app = runtimeApp(process.env, true, Fastify(serverOptions));
// Let the runtime finish importing the module before it acknowledges listen.
app.listen({ host: "127.0.0.1", port: 3000 }).catch(() => {
  console.error("Twiggy listener failed to start");
  process.exitCode = 1;
});
