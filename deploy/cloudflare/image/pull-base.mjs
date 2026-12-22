// Pulls node:22-bookworm-slim linux/amd64 manifest, config and layers from Docker Hub.
import { writeFileSync, existsSync, mkdirSync } from 'node:fs';
const out = '/tmp/img/base'; mkdirSync(out, { recursive: true });
const repo = 'library/node', tag = '22-bookworm-slim';
const tok = (await (await fetch(`https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repo}:pull`)).json()).token;
const H = { authorization: `Bearer ${tok}` };
const get = (p, accept) => fetch(`https://registry-1.docker.io/v2/${repo}/${p}`, { headers: { ...H, accept } });
const idx = await (await get(`manifests/${tag}`, 'application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.list.v2+json')).json();
const m = idx.manifests.find((x) => x.platform?.architecture === 'amd64' && x.platform?.os === 'linux');
const man = await (await get(`manifests/${m.digest}`, m.mediaType)).json();
writeFileSync(`${out}/manifest.json`, JSON.stringify(man));
writeFileSync(`${out}/index-digest.txt`, m.digest);
for (const b of [man.config, ...man.layers]) {
  const f = `${out}/${b.digest.replace(':', '_')}`;
  if (existsSync(f)) continue;
  const r = await get(`blobs/${b.digest}`);
  writeFileSync(f, Buffer.from(await r.arrayBuffer()));
  console.log('got', b.digest, b.size);
}
console.log(m.digest, man.mediaType);
