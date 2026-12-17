import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import process from "node:process";

const server = createServer((_, response) => {
  response.end(`verify-app stage=${process.env.ALCHEMY_STAGE ?? "none"}\n`);
});
server.listen(0, "127.0.0.1", () => {
  const { port } = server.address() as AddressInfo;
  console.log(`verify-app listening on ${String(port)}`);
  writeFileSync(process.env.RIGGING_ENDPOINT ?? "", JSON.stringify({ port }));
});
