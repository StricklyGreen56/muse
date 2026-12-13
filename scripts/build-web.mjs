// Bundles the dashboard / Discord Activity page into dist/web.
import {build} from 'esbuild';
import {copyFile, mkdir} from 'node:fs/promises';

await mkdir('dist/web', {recursive: true});
await build({
  entryPoints: ['web/app.ts'],
  bundle: true,
  format: 'esm',
  target: 'es2020',
  minify: true,
  sourcemap: false,
  outfile: 'dist/web/app.js',
  logLevel: 'warning',
});
await copyFile('web/index.html', 'dist/web/index.html');
await copyFile('web/app.css', 'dist/web/app.css');
console.log('Built dashboard into dist/web');
