#!/usr/bin/env node
// Starts Excali Slides in production mode. Run `npm run build` once before the first start.
//
//   excali-slides [--port 4173] [--host 127.0.0.1] [--dir ~/Documents/Slides]
//
// Flags override the PORT, HOST and SLIDES_DIR environment variables (see server/prod.js).
import { parseArgs } from "node:util";

const HELP = `Usage: excali-slides [options]

  --port <n>     Port to listen on (default 4173, or $PORT)
  --host <addr>  Address to listen on (default 127.0.0.1, or $HOST).
                 Anything other than a local address needs SLIDES_PASSWORD.
  --dir <path>   Projects folder (default ~/Documents/Slides, or $SLIDES_DIR)
  -h, --help     Show this help
`;

let values;
try {
  ({ values } = parseArgs({
    options: {
      port: { type: "string" },
      host: { type: "string" },
      dir: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  }));
} catch (e) {
  console.error(`${e.message}\n\n${HELP}`);
  process.exit(2);
}
if (values.help) {
  console.log(HELP);
  process.exit(0);
}
if (values.port) process.env.PORT = values.port;
if (values.host) process.env.HOST = values.host;
if (values.dir) process.env.SLIDES_DIR = values.dir;

const { startServer } = await import("../server/prod.js");
try {
  await startServer();
} catch (e) {
  console.error(`Could not start Excali Slides: ${e.message}`);
  process.exit(1);
}
