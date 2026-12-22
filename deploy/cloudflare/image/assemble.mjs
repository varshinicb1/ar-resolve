import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const d = (b) => 'sha256:' + createHash('sha256').update(b).digest('hex');
const base = JSON.parse(readFileSync('/tmp/img/base/manifest.json'));
const cfg = JSON.parse(readFileSync(`/tmp/img/base/${base.config.digest.replace(':', '_')}`));
const tar = readFileSync('/tmp/img/app.tar'), gz = readFileSync('/tmp/img/app.tar.gz');
const env = (cfg.config.Env || []).filter((e) => !/^(NODE_ENV|AR_ENV|PORT|AR_DB|AR_BACKUP_DIR|SQLITE_TMPDIR)=/.test(e));
cfg.config.Env = [...env, 'NODE_ENV=production', 'AR_ENV=production', 'PORT=8080', 'AR_DB=/data/ar-resolve.db', 'AR_BACKUP_DIR=/backups', 'SQLITE_TMPDIR=/tmp'];
cfg.config.WorkingDir = '/app'; cfg.config.User = 'node'; cfg.config.ExposedPorts = { '8080/tcp': {} };
cfg.config.Entrypoint = ['docker-entrypoint.sh'];
cfg.config.Cmd = ['node', '--disable-warning=ExperimentalWarning', 'server/main.ts'];
cfg.rootfs.diff_ids.push(d(tar));
cfg.history = [...(cfg.history || []), { created: '2026-12-22T00:00:00Z', created_by: 'DenyFix app layer (Dockerfile runtime stage, assembled without a Docker daemon)' }];
cfg.created = '2026-12-22T00:00:00Z';
const cfgBuf = Buffer.from(JSON.stringify(cfg));
writeFileSync('/tmp/img/config.json', cfgBuf);
const man = { schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
  config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: d(cfgBuf), size: cfgBuf.length },
  layers: [...base.layers, { mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: d(gz), size: gz.length }] };
writeFileSync('/tmp/img/manifest.json', JSON.stringify(man));
console.log(JSON.stringify(man.layers.map((l) => [l.mediaType.split('.').pop(), l.size])), man.config.digest);
