import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const original = 'dd6b0bd3f8d067050fc27780f2fc61b30bc5b4445523974de31fb44e0f2728f7';
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function patchDataprep(file) {
  const bytes = readFileSync(file);
  if (digest(bytes) !== original) throw Error('unexpected dataprep recipes.py source');
  const source = bytes.toString('utf8')
    .replace(
      '    def write(self, chunk=0, df=None):\n        size = df.shape[0]\n        if (self.name == "inmemory"):\n            return size\n',
      `    def write(self, chunk=0, df=None):
        size = df.shape[0]
        if (self.name == "inmemory"):
            return size
        if self.connector.type == "elasticsearch":
            # The writer may have been forked after the index was created.
            # Use a fresh connection pool and let the recipe account for retries.
            es = Elasticsearch(
                self.connector.host, port=self.connector.port,
                scheme=self.connector.scheme, timeout=self.connector.timeout,
                max_retries=0)
`)
    .replace('helpers.bulk(self.connector.es, actions)', 'helpers.bulk(es, actions)');
  const patched = digest(source);
  if (patched !== '6a1e9924e769977e098f77227cb66337f57bb77ed5cb965fae873bbb3c8ed565') throw Error('unexpected patched dataprep recipes.py source');
  writeFileSync(file, source);
  return { originalSha256: original, patchedSha256: patched };
}
