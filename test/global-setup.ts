import { execSync } from "node:child_process";

/** The S3 test store (Garage) needs a layout, key and bucket before any test uploads. */
export default function setup() {
  execSync("bash test/garage-init.sh", { stdio: "inherit", timeout: 120_000 });
}
