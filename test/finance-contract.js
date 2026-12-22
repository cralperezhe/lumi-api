import { startTestServer, registerUser } from "./helpers.js";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
const server = await startTestServer();
try {
  const { token } = await registerUser(server.base);
  const cwd = fileURLToPath(new URL("../../my-app/", import.meta.url));
  const child = spawn(
    "node_modules/.bin/jest",
    ["--runInBand", "financeSync.test.ts"],
    {
      cwd,
      stdio: "inherit",
      env: {
        ...process.env,
        LUMI_TEST_ORIGIN: server.base,
        LUMI_TEST_SESSION: token,
      },
    },
  );
  process.exitCode = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
} finally {
  await server.close();
}
