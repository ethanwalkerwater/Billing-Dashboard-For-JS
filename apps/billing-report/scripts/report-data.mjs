import { readFileSync } from "node:fs";
import { buildReportFromCsv } from "../../../packages/billing-core/src/report-core.js";

try {
  const report = buildReportFromCsv(readFileSync(0, "utf8"), process.argv[2]);
  process.stdout.write(JSON.stringify(report));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
