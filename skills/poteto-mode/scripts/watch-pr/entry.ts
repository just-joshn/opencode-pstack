import { requireCommander } from "../bootstrap.ts";

requireCommander();
const { main } = await import("./cli.ts");
process.exitCode = await main(process.argv.slice(2));
