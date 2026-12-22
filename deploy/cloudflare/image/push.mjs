import { readFileSync } from 'node:fs';
const [, , user, pass, name, tag] = process.argv;
const reg = 'https://registry.cloudflare.com';
const acct = 'eb752e5583be446361c38bbf05b22517';
const repo = `${acct}/${name}`;
let auth = 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
async function req(method, url, body, headers = {}) {
  let r = await fetch(url.startsWith('http') ? url : reg + url, { method, body, headers: { authorization: auth, ...headers }, redirect: 'manual' });
  if (r.status === 401) {
    const h = r.headers.get('www-authenticate') || '';
    const m = /Bearer realm="([^"]+)",service="([^"]+)"(?:,scope="([^"]+)")?/.exec(h);
    if (m) {
      const t = await fetch(`${m[1]}?service=${encodeURIComponent(m[2])}&scope=${encodeURIComponent(m[3] || `repository:${repo}:push,pull`)}`, { headers: { authorization: 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64') } });
      const j = await t.json(); auth = 'Bearer ' + (j.token || j.access_token);
      r = await fetch(url.startsWith('http') ? url : reg + url, { method, body, headers: { authorization: auth, ...headers }, redirect: 'manual' });
    } else console.log('401 header', h);
  }
  return r;
}
const man = JSON.parse(readFileSync('/tmp/img/manifest.json'));
const blobs = [[man.config.digest, '/tmp/img/config.json'], ...man.layers.map((l, i) => [l.digest, i === man.layers.length - 1 ? '/tmp/img/app.tar.gz' : `/tmp/img/base/${l.digest.replace(':', '_')}`])];
for (const [dg, file] of blobs) {
  const h = await req('HEAD', `/v2/${repo}/blobs/${dg}`);
  if (h.status === 200) { console.log('exists', dg.slice(0, 19)); continue; }
  const s = await req('POST', `/v2/${repo}/blobs/uploads/`);
  if (s.status !== 202) { console.log('start failed', s.status, await s.text()); process.exit(1); }
  let loc = s.headers.get('location'); if (!loc.startsWith('http')) loc = reg + loc;
  const u = new URL(loc); u.searchParams.set('digest', dg);
  const p = await req('PUT', u.toString(), readFileSync(file), { 'content-type': 'application/octet-stream' });
  console.log('put', dg.slice(0, 19), p.status, p.status >= 300 ? (await p.text()).slice(0, 300) : '');
  if (p.status >= 300) process.exit(1);
}
const m = await req('PUT', `/v2/${repo}/manifests/${tag}`, readFileSync('/tmp/img/manifest.json'), { 'content-type': man.mediaType });
console.log('manifest', m.status, (await m.text()).slice(0, 300), m.headers.get('docker-content-digest'));
