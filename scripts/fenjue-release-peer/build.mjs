import { isBuiltin } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir, writeFile } from "node:fs/promises";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
const output = resolve(process.argv[2] ?? resolve(repo, "build/fenjue-release-peer/peer.mjs"));

const result = await build({
  entryPoints: [resolve(here, "peer.ts")],
  outfile: output,
  absWorkingDir: repo,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  write: false,
  metafile: true,
  define: {
    __ZCODE_ENV__: JSON.stringify("production"),
    __ZCODE_PRODUCT_FLAVOR__: JSON.stringify("fenjue"),
    "process.env.WS_NO_BUFFER_UTIL": '"1"',
    "process.env.WS_NO_UTF_8_VALIDATE": '"1"',
  },
  plugins: [
    {
      // RelayClient retains the product's device signing and pairing validation. The standalone
      // entry injects the local identity and registers no interactive pairing handler.
      name: "standalone-credentials",
      setup(build) {
        build.onResolve({ filter: /^@zcode\/services\/node$/ }, () => ({
          path: "desktop-credential-service",
          namespace: "release-peer",
        }));
        build.onLoad({ filter: /^desktop-credential-service$/, namespace: "release-peer" }, () => ({
          contents:
            'export function createCredentialService() { throw new Error("Desktop credentials unavailable"); }',
          loader: "js",
        }));
      },
    },
  ],
  banner: {
    js: 'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);',
  },
});

const [artifact] = result.outputFiles;
if (!artifact || result.outputFiles.length !== 1)
  throw new Error("Expected a single release peer bundle");
for (const { imports } of Object.values(result.metafile.outputs)) {
  if (imports.some(({ path }) => !isBuiltin(path)))
    throw new Error("Release peer bundle has external packages");
}
await mkdir(dirname(output), { recursive: true });
await writeFile(output, artifact.contents);
process.stdout.write(`Built ${output}\n`);
