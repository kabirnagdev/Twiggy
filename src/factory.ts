import { Refusal } from "./guardrails.ts";
import { genie } from "./genie.ts";
import { conversations } from "./conversation.ts";
import Fastify from "fastify";
import { betterAuth } from "better-auth";
import { z } from "zod";
import { Pool } from "pg";
import {
  identify,
  issueForAccount,
  services,
  createEvaluation,
} from "./domain.ts";
import { ordering } from "./ordering.ts";

export const serverOptions = { bodyLimit: 16384 };

export function build(
  db: Pool,
  secret: string,
  baseURL: string,
  app = Fastify(serverOptions),
  clock = () => new Date(),
  hosted = false,
  fixtures?: "isolated-test",
) {
  const allowEvaluation = !hosted && fixtures === "isolated-test";
  const auth = betterAuth({
    database: db,
    secret,
    baseURL,
    emailAndPassword: {
      enabled: true,
      autoSignIn: false,
      minPasswordLength: 12,
    },
  });
  app.get("/health", async (_req, reply) => {
    try {
      const {
        rows: [data],
      } = await db.query({
        text: "SELECT (SELECT count(*) FROM restaurants)::int AS restaurants, (SELECT count(*) FROM dishes)::int AS dishes",
      });
      if (data.restaurants >= 120 && data.dishes >= 3000)
        return { status: "ok", ...data };
    } catch {
      /* Do not expose database errors. */
    }
    return reply.code(503).send({ status: "unavailable" });
  });
  const credentials = z.strictObject({
    email: z.email(),
    password: z.string().min(12).max(128),
  });
  app.setErrorHandler((err, _req, res) => {
    if (err instanceof Refusal)
      return res
        .code(err.code === "INVALID_INPUT" ? 400 : 409)
        .send(err.toJSON());
    if ((err as { code?: string }).code === "TG409")
      return res.code(409).send({ error: "Illegal order transition" });
    const status =
      err instanceof z.ZodError
        ? 400
        : (err as { statusCode?: number }).statusCode;
    if (status === 429)
      return res
        .code(429)
        .send({ error: "Too many sessions or tokens. Try again in an hour." });
    if (status === 401)
      return res.code(401).send({ error: "Check your email and password." });
    if (status && status >= 400 && status < 500)
      return res.code(status).send({ error: "Invalid request" });
    return res.code(500).send({ error: "Internal error" });
  });
  app.addHook("onRequest", async (req, res) => {
    res.header("Cache-Control", "no-store");
    if (Object.keys(req.query as object).length)
      return res.code(400).send({ error: "Unexpected query" });
  });
  // Passwordless evaluation users cannot authenticate on the approval page.
  let resetAt = 0,
    issued = 0;
  app.post("/api/eval/token", async (req, res) => {
    if (!allowEvaluation)
      return res
        .code(403)
        .send({ error: "Evaluation tokens disabled. Sign in to use Twiggy." });
    if (Date.now() >= resetAt) {
      resetAt = Date.now() + 60000;
      issued = 0;
    }
    if (++issued > 60)
      return res.code(429).send({ error: "Try again in one minute." });
    return createEvaluation(db, req.body);
  });
  app.post("/api/register", async (req, res) => {
    const body = credentials
      .extend({ name: z.string().trim().min(1).max(100) })
      .parse(req.body);
    await auth.api.signUpEmail({ body });
    return res.code(201).send({ registered: true });
  });
  async function authenticate(body: z.infer<typeof credentials>) {
    const login = await auth.api.signInEmail({ body });
    // The cookie session is never exposed or accepted by the commerce API.
    await db.query('DELETE FROM session WHERE "userId"=$1 AND token=$2', [
      login.user.id,
      login.token,
    ]);
    return login.user.id;
  }
  const dispatch = ordering(
    app,
    db,
    new URL(baseURL).origin,
    secret,
    authenticate,
    clock,
    allowEvaluation,
  );
  genie(app, conversations(db, allowEvaluation), hosted, dispatch);
  async function mint(owner: string, personal = false) {
    const result = await issueForAccount(db, owner, personal);
    if (!result)
      throw Object.assign(new Error("Issuance limit"), { statusCode: 429 });
    return result;
  }
  app.post("/api/login", async (req, res) => {
    return res.send(
      await mint(await authenticate(credentials.parse(req.body))),
    );
  });
  app.register(
    async (api) => {
      api.decorateRequest("owner", "");
      api.addHook("onRequest", async (req, res) => {
        const owner = await identify(
          db,
          req.headers.authorization,
          allowEvaluation,
        );
        if (!owner) return res.code(401).send({ error: "Unauthorized" });
        req.setDecorator("owner", owner);
      });
      api.addHook("preHandler", async (req) => {
        if (
          (req.method !== "PATCH" &&
            ![
              "/api/cart/items",
              "/api/search",
              "/api/menu",
              "/api/profile",
              "/api/tokens",
            ].includes(req.routeOptions.url ?? "")) ||
          req.method === "DELETE" ||
          req.method === "GET" ||
          req.method === "HEAD"
        )
          z.undefined().parse(req.body);
      });
      const id = z.strictObject({ id: z.uuid() });
      const qty = z.strictObject({
        quantity: z.int().positive().max(2147483647),
      });
      function route(
        method: "GET" | "DELETE" | "PATCH" | "POST",
        url: string,
        action: (
          s: ReturnType<typeof services>,
          key: string,
          body: unknown,
        ) => Promise<unknown>,
      ) {
        api.route({
          method,
          url,
          async handler(req, res) {
            const key = url.includes(":id") ? id.parse(req.params).id : "";
            const result = await action(
              services(db, req.getDecorator<string>("owner"), clock),
              key,
              req.body,
            );
            if (result === undefined)
              return res.code(404).send({ error: "Not found" });
            return result;
          },
        });
      }
      route("GET", "/account", (s) => s.settings());
      route("GET", "/basket", (s) => s.viewCart());
      route("POST", "/search", async (s, _, body) => {
        const { address_id, ...filters } = z
          .object({ address_id: z.uuid() })
          .catchall(z.unknown())
          .parse(body);
        return s.search(address_id, filters);
      });
      route("POST", "/menu", (s, _, body) =>
        s.menu(
          z
            .strictObject({ restaurant_id: z.string().min(1).max(100) })
            .parse(body).restaurant_id,
        ),
      );
      route("POST", "/orders/sync", (s) => s.syncOrders());
      for (const path of ["/profile", "/tokens"]) {
        api.post(path, async (req, res) => {
          const owner = req.getDecorator<string>("owner");
          const body = (
            path === "/profile"
              ? credentials.extend({ profile: z.unknown() })
              : credentials
          ).parse(req.body);
          const verified = await authenticate({
            email: body.email,
            password: body.password,
          });
          if (verified !== owner)
            return res.code(403).send({ error: "Use your current account." });
          return path === "/tokens"
            ? mint(owner, true)
            : services(db, owner, clock).save(
                "profile" in body ? body.profile : null,
              );
        });
      }
      route("POST", "/cart/items", (s, _key, body) => s.addToCart(body));
      route("GET", "/cart", (s) => s.cart());
      route("DELETE", "/cart", (s) => s.clear());
      route("PATCH", "/cart/items/:id", (s, k, b) =>
        s.changeItem(k, qty.parse(b).quantity),
      );
      route("DELETE", "/cart/items/:id", (s, k) => s.changeItem(k));
      route("GET", "/orders", (s) => s.orders());
      route("GET", "/orders/:id", (s, k) => s.order(k));
      route("POST", "/orders/:id/cancel", (s, k) => s.orderProgress(k, true));
      route("GET", "/tokens", (s) => s.tokens());
      route("DELETE", "/tokens/:id", (s, k) => s.revoke(k));
    },
    { prefix: "/api" },
  );
  return app;
}

export function runtimeApp(
  env: NodeJS.ProcessEnv,
  hosted: boolean,
  server = Fastify(serverOptions),
) {
  const config = z
    .object({
      DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
      BETTER_AUTH_SECRET: z.string().refine((s) => s.trim().length >= 32),
      BASE_URL: z
        .url({ protocol: hosted ? /^https$/ : /^https?$/ })
        .refine((s) => {
          const url = URL.parse(s);
          return !!url && (s === url.origin || s === url.origin + "/");
        }),
    })
    .safeParse({
      DATABASE_URL: env.DATABASE_URL,
      BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET,
      BASE_URL: env.BASE_URL ?? (hosted ? undefined : "http://localhost:3000"),
    });
  if (!config.success) {
    const keys = config.error.issues.map((issue) => issue.path[0]);
    const message =
      "Twiggy invalid runtime settings: " + [...new Set(keys)].join(", ");
    if (!hosted) throw new Error(message);
    console.error(message);
    // Never initialize auth, checkout or a database connection with fallback credentials.
    server.setNotFoundHandler(async (_req, reply) =>
      reply.header("Cache-Control", "no-store").code(503).send({
        status: "unavailable",
        error: "Service configuration incomplete",
      }),
    );
    return server;
  }
  const db = new Pool({
    connectionTimeoutMillis: 2000,
    statement_timeout: 5000,
    connectionString: config.data.DATABASE_URL,
  });
  const app = build(
    db,
    config.data.BETTER_AUTH_SECRET,
    config.data.BASE_URL,
    server,
    undefined,
    hosted,
  );
  app.addHook("onClose", async () => db.end());
  return app;
}
