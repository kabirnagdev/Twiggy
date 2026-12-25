import { runtimeApp } from "./factory.ts";

// Let the runtime finish importing the module before it acknowledges listen.
const app = runtimeApp(process.env, true);
app.listen({ host: "127.0.0.1", port: 3000 }).catch(() => {
  console.error("Twiggy listener failed to start");
  process.exitCode = 1;
});
