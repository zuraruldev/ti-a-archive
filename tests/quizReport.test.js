const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const http = require('http');

const apiRoutes = require('../server/routes/api');
const adminRoutes = require('../server/routes/admin');
const db = require('../server/db/database');
const seedDatabase = require('../server/db/seeders');

const { ADMIN_SECRET: ADMIN_KEY } = require('../server/lib/userAuth');

function createTestServer() {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api', apiRoutes);
  app.use('/api/admin', adminRoutes);
  return app;
}

test('POST /api/quiz/report validates input and persists reports in SQLite', async () => {
  seedDatabase();
  const sampleQuestion = db.prepare('SELECT id, subject_slug FROM questions LIMIT 1').get();
  assert.ok(sampleQuestion, 'Expected at least one seeded question');

  const app = createTestServer();
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, resolve));
  const port = server.address().port;
  const marker = `test-report-${Date.now()}`;

  try {
    // 1. Missing questionId -> 400
    const missingIdRes = await fetch(`http://localhost:${port}/api/quiz/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Kunci jawaban salah' })
    });
    assert.strictEqual(missingIdRes.status, 400);

    // 2. Unknown questionId -> 404
    const unknownIdRes = await fetch(`http://localhost:${port}/api/quiz/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ questionId: 'nonexistent_q_id', reason: 'Kunci jawaban salah' })
    });
    assert.strictEqual(unknownIdRes.status, 404);

    // 3. Empty/whitespace reason -> 400
    const emptyReasonRes = await fetch(`http://localhost:${port}/api/quiz/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ questionId: sampleQuestion.id, reason: '   ' })
    });
    assert.strictEqual(emptyReasonRes.status, 400);

    // 4. Valid report -> 201 and stored in question_reports table
    const okRes = await fetch(`http://localhost:${port}/api/quiz/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ questionId: sampleQuestion.id, reason: `  ${marker}  ` })
    });
    assert.strictEqual(okRes.status, 201);
    const okBody = await okRes.json();
    assert.strictEqual(okBody.success, true);

    const saved = db.prepare(
      'SELECT id, question_id, subject_slug, reason, user_id FROM question_reports WHERE reason = ?'
    ).get(marker);
    assert.ok(saved, 'Expected report to be persisted in question_reports');
    assert.strictEqual(saved.question_id, sampleQuestion.id);
    assert.strictEqual(saved.subject_slug, sampleQuestion.subject_slug);
    assert.strictEqual(saved.user_id, null);

    // 4b. Re-running seedDatabase() must preserve existing question reports (no ON DELETE CASCADE wipe)
    seedDatabase({ skipSync: true });
    const afterReseed = db.prepare('SELECT id FROM question_reports WHERE id = ?').get(saved.id);
    assert.ok(afterReseed, 'Expected report to survive seedDatabase() re-runs');

    // 5. Admin GET /api/admin/reports rejects unauthenticated requests
    const unauthReportsRes = await fetch(`http://localhost:${port}/api/admin/reports`);
    assert.strictEqual(unauthReportsRes.status, 403);

    // 6. Admin GET /api/admin/reports returns joined report with parsed options and supports subject filter
    const listRes = await fetch(
      `http://localhost:${port}/api/admin/reports?subject=${encodeURIComponent(sampleQuestion.subject_slug)}`,
      { headers: { 'x-admin-key': ADMIN_KEY } }
    );
    assert.strictEqual(listRes.status, 200);
    const listBody = await listRes.json();
    assert.ok(Array.isArray(listBody.reports), 'Expected reports array');
    const found = listBody.reports.find(r => r.id === saved.id);
    assert.ok(found, 'Expected created report to appear in admin reports list');
    assert.strictEqual(found.question_id, sampleQuestion.id);
    assert.strictEqual(found.reason, marker);
    assert.ok(Array.isArray(found.options), 'Expected parsed question options array');

    // 7. Admin DELETE /api/admin/reports/:id returns 404 for unknown report
    const missingDelRes = await fetch(`http://localhost:${port}/api/admin/reports/nonexistent_rep`, {
      method: 'DELETE',
      headers: { 'x-admin-key': ADMIN_KEY }
    });
    assert.strictEqual(missingDelRes.status, 404);

    // 8. Admin DELETE /api/admin/reports/:id deletes the report
    const delRes = await fetch(`http://localhost:${port}/api/admin/reports/${saved.id}`, {
      method: 'DELETE',
      headers: { 'x-admin-key': ADMIN_KEY }
    });
    assert.strictEqual(delRes.status, 200);
    const delBody = await delRes.json();
    assert.strictEqual(delBody.success, true);

    const afterDelete = db.prepare('SELECT id FROM question_reports WHERE id = ?').get(saved.id);
    assert.strictEqual(afterDelete, undefined);
  } finally {
    db.prepare('DELETE FROM question_reports WHERE reason = ?').run(marker);
    server.close();
  }
});
