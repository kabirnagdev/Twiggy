import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { randomUUID, createHash } from "node:crypto";
const lock = createHash("sha256")
  .update(readFileSync("package-lock.json"))
  .digest("hex");
const cached =
  spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "--pull=never",
      "--network",
      "none",
      "twiggy-genie-api",
      "sha256sum",
      "package-lock.json",
    ],
    { encoding: "utf8" },
  ).stdout?.split(" ")[0] === lock;
mkdirSync("eval-results", { recursive: true });
const args = [
  "compose",
  "-p",
  "twiggy-eval-" + randomUUID(),
  "-f",
  "compose.eval.yaml",
];
function compose(...command) {
  const result = spawnSync("docker", [...args, ...command], {
    stdio: "inherit",
    env: {
      ...process.env,
      EVAL_IMAGE: cached ? "twiggy-genie-api" : "twiggy-eval-runner",
      EVAL_UID: String(process.getuid?.() ?? 1000),
    },
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}
try {
  process.exitCode = compose(
    "up",
    cached ? "--no-build" : "--build",
    "--abort-on-container-exit",
    "--exit-code-from",
    "runner",
  );
} finally {
  if (compose("down")) process.exitCode = 1;
}
