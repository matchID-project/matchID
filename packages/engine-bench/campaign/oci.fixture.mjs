// Smallest valid `docker save` archive in the OCI layout: one platform
// manifest, its configuration and no layer bytes. Digests are the real ones.
import { sha } from './reframe.mjs';
function header(name, size) {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100);
  block.write('0000644\0', 100);
  block.write('0000000\0', 108);
  block.write('0000000\0', 116);
  block.write(size.toString(8).padStart(11, '0') + '\0', 124);
  block.write('00000000000\0', 136);
  block.write('        ', 148);
  block.write('0', 156);
  block.write('ustar\0' + '00', 257);
  const sum = block.reduce((a, b) => a + b, 0);
  block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return block;
}
const tar = (members) =>
  Buffer.concat([
    ...Object.entries(members).flatMap(([name, data]) => {
      const bytes = Buffer.from(data);
      return [
        header(name, bytes.length),
        bytes,
        Buffer.alloc((512 - (bytes.length % 512)) % 512),
      ];
    }),
    Buffer.alloc(1024),
  ]);
export function image({
  os = 'linux',
  architecture = 'amd64',
  diff_ids = ['sha256:' + '1'.repeat(64)],
  // Bytes stored under the configuration digest, when they are not its own.
  stored,
} = {}) {
  const config = JSON.stringify({
      architecture,
      os,
      rootfs: { type: 'layers', diff_ids },
    }),
    configDigest = sha(config);
  const manifest = JSON.stringify({
      schemaVersion: 2,
      config: {
        mediaType: 'application/vnd.oci.image.config.v1+json',
        digest: 'sha256:' + configDigest,
        size: config.length,
      },
      layers: [],
    }),
    platform = sha(manifest);
  const bytes = tar({
    'index.json': JSON.stringify({
      schemaVersion: 2,
      manifests: [
        {
          digest: 'sha256:' + platform,
          size: manifest.length,
          platform: { architecture, os },
        },
      ],
    }),
    'manifest.json': JSON.stringify([
      { Config: 'blobs/sha256/' + configDigest, RepoTags: ['x:1'], Layers: [] },
    ]),
    'oci-layout': JSON.stringify({ imageLayoutVersion: '1.0.0' }),
    ['blobs/sha256/' + platform]: manifest,
    ['blobs/sha256/' + configDigest]: stored ?? config,
  });
  return { bytes, config: configDigest, platform };
}
