import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
const secret = () => randomBytes(32).toString("hex");
writeFileSync(
  new URL("../.env", import.meta.url),
  "POSTGRES_PASSWORD=" + secret() + "\nBETTER_AUTH_SECRET=" + secret() + "\n",
  { flag: "wx", mode: 0o600 },
);
