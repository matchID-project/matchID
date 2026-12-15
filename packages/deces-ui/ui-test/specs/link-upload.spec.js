const { createHash } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const { resolve } = require('node:path');
const { test, expect } = require('@playwright/test');
const { apiPath, loginByApi, uniqueEmail } = require('../helpers/link-session');

if (process.env.BULK_TEST_BACKEND_URL) test.use({ baseURL: process.env.BULK_TEST_BACKEND_URL });

for (const type of ['csv', 'gedcom', 'legacy csv']) {
  test(`the link form queues a default ${type} upload`, async ({ request, baseURL }) => {
    // The standalone UI helper is an ES module and the Playwright package uses CommonJS.
    const source = await readFile(resolve(__dirname, '../../src/components/tools/csvUpload.js'));
    const { csvUploadForm } = await import(`data:text/javascript;base64,${source.toString('base64')}`);
    const { token } = await loginByApi(request, uniqueEmail('upload'));
    const gedcom = type === 'gedcom';
    const separator = gedcom ? '\t' : ',';
    const birthDate = gedcom ? '19020417' : '17/04/1902';
    const csv = `nom${separator}prenom${separator}naissance\nDupont${separator}Jean${separator}${birthDate}\n`;
    const file = gedcom
      ? new File(['0 HEAD\n1 GEDC\n2 VERS 5.5.1\n0 @I1@ INDI\n1 NAME Jean /Dupont/\n0 TRLR\n'], 'tree.ged')
      : new File([csv], 'clients.csv');
    const mapping = { lastName: 'nom', firstName: 'prenom', birthDate: 'naissance' };
    const dateFormat = gedcom ? 'yyyyMMdd' : 'dd/MM/yyyy';
    const form = csvUploadForm({
      csv: { type, sep: separator, encoding: 'utf-8', skipLines: 0, ...(gedcom && { dateFormat, csv }) },
      api: { candidateNumber: 10, pruneScore: 0.3 },
    }, { reverse: mapping }, file);
    expect(form.has('tmpfilePersistence')).toBe(false);
    if (type === 'legacy csv') form.append('tmpfilePersistence', 'undefined');

    const headers = { Authorization: `Bearer ${token}` };
    const upload = await fetch(`${baseURL}${apiPath}/search/csv`, { method: 'POST', headers, body: form });
    expect(upload.status).toBe(200);
    const body = await upload.json();
    expect(body).toEqual({ msg: 'started', id: expect.any(String) });
    const jobId = createHash('sha256').update(body.id).digest('hex');
    await expect.poll(async () => {
      const response = await request.get(`${apiPath}/queue/jobs`, { headers, params: { jobId } });
      expect(response.status()).toBe(200);
      const { job } = await response.json();
      expect(job.data).toMatchObject({ ...mapping, sep: separator, candidateNumber: 10, dateFormat });
      expect(job.data.tmpfilePersistence).toBeGreaterThanOrEqual(60_000);
      return job.status;
    }).toBe('completed');

    const result = await request.get(`${apiPath}/search/json/${body.id}`, { headers });
    expect(result.status()).toBe(200);
    expect((await result.json())[1]).toMatchObject({ firstName: 'Jean', lastName: 'Dupont', birthDate });
  });
}
