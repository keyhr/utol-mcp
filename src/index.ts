#!/usr/bin/env node
import { parse, populate } from "dotenv";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "./cli.js";
import { dataDir } from "./config.js";
import { logger } from "./logger.js";

// stdout を JSON-RPC 専用にするため、案内を出力する dotenv.config は使わない。
try {
  populate(process.env, parse(readFileSync(join(dataDir(), ".env"), "utf8")));
} catch (err) {
  if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) {
    throw err;
  }
}

runCli(process.argv).catch((err) => {
  logger.error("致命的なエラー", { message: err instanceof Error ? err.message : String(err) });
  process.exitCode = 1;
});
