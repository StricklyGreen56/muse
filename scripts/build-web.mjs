// Bundles the dashboard / Discord Activity page into dist/web.
import {build} from 'esbuild';
import {createHash} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';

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

// Version the file addresses so no cache (browser, Discord or Cloudflare) can serve an old copy.
const hash = async file => createHash('sha256').update(await readFile(file)).digest('hex').slice(0, 12);
const css = await readFile('web/app.css', 'utf8');
await writeFile('dist/web/app.css', css);
const html = (await readFile('web/index.html', 'utf8'))
  .replace('/app.css', `/app.css?v=${await hash('dist/web/app.css')}`)
  .replace('/app.js', `/app.js?v=${await hash('dist/web/app.js')}`);
await writeFile('dist/web/index.html', html);
console.log('Built dashboard into dist/web');
