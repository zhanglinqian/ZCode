import { cp, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../", import.meta.url));
const build = resolve(source, "../../build");
await mkdir(build, { recursive: true });
const output = await mkdtemp(join(build, "fenjue-publisher-"));
const modules = ["server", "cli", "inventory", "chunks", "blockmap", "delta", "handoff", "release"];
for (const name of modules) {
  await cp(join(source, name + ".mjs"), join(output, name + ".mjs"));
}
const require = createRequire(import.meta.url);
const dependency = dirname(require.resolve("yaml/package.json"));
await cp(dependency, join(output, "node_modules/yaml"), { recursive: true });
for (const name of ["server.example.json", "fenjue-publisher.service", "README.md"]) {
  await cp(join(source, "deploy", name), join(output, name));
}
await writeFile(join(output, "package.json"), JSON.stringify({private: true, type: "module"}) + "\n");
console.log(output);
