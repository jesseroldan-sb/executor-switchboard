import { build } from "esbuild";

const shared = { bundle: true, write: false, format: "esm", target: "es2022", logLevel: "warning", metafile: true };

const results = await Promise.all([
  build({ ...shared, entryPoints: ["app/index.ts"], platform: "neutral", external: ["apps"] }),
  build({
    ...shared,
    entryPoints: ["app/ui/main.tsx"],
    platform: "browser",
    jsx: "automatic",
    minify: true,
    outdir: "dist",
    define: { "process.env.NODE_ENV": '"production"' },
  }),
]);

const page = Object.keys(results[1].metafile.inputs);
const leaked = page.filter((path) => /^app\/src\/(?!schema|mentions)/.test(path));
if (leaked.length > 0) throw new Error(`Server modules reached the browser bundle: ${leaked.join(", ")}`);

for (const { outputFiles } of results)
  for (const file of outputFiles) console.log(`${file.path.split(/[\\/]/).at(-1)}  ${(file.contents.length / 1024).toFixed(1)} kB`);
