const { context } = require("esbuild");

const watch = process.argv.includes("--watch");
const production = process.argv.includes("--production");

(async () => {
  const ctx = await context({
    entryPoints: ["./src/extension.ts"],
    outfile: "./out/extension.js",
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",   // Node of VS Code 1.90 (engines.vscode)
    external: ["vscode"],
    minify: production,
    sourcemap: !production,
  });
  if (watch) {
    await ctx.watch();
    console.log("Watching for changes...");
  } else {
    await ctx.rebuild();
    await ctx.dispose();
    console.log("Build complete");
  }
})().catch(err => {
  console.error(err);
  process.exit(1);
});
