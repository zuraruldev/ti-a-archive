const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const http = require('http');

const adminRoutes = require('../server/routes/admin');
const db = require('../server/db/database');
const { parseFrontmatter } = require('../server/lib/markdownHelper');

const { ADMIN_SECRET: ADMIN_KEY } = require('../server/lib/userAuth');

function createTestServer() {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/admin', adminRoutes);
  return app;
}

test('POST /api/admin/explanations/upload rejects unauthorized request', async () => {
  const app = createTestServer();
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, resolve));
  const port = server.address().port;

  try {
    const res = await fetch(`http://localhost:${port}/api/admin/explanations/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject_slug: 'alpro',
        chapter_order: 1,
        topic_title: 'Test',
        content: '# Test'
      })
    });
    assert.strictEqual(res.status, 403);
  } finally {
    server.close();
  }
});

test('POST /api/admin/explanations/upload writes disk file and updates SQLite with overwrite', async () => {
  const app = createTestServer();
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, resolve));
  const port = server.address().port;

  const testSubject = 'upload_test_subj';
  db.prepare(`
    INSERT OR REPLACE INTO subjects (id, slug, name, icon, accent, description, order_index)
    VALUES ('subj_upload_test', 'upload_test_subj', 'Upload Test', 'Code2', 'emerald', 'Desc', 999)
  `).run();

  const targetDir = path.join(__dirname, `../server/db/data/md/semester-2/pre-uts/${testSubject}`);
  const testTitle1 = 'Modul Khusus: Uji Coba Unggah Awal';
  const testContent1 = '# Modul Khusus: Uji Coba Unggah Awal\n\nPenjelasan materi awal bab 1 untuk pengujian upload.';
  const testTitle2 = 'Modul Khusus: Uji Coba Unggah Revisi Overwrite';
  const testContent2 = '# Modul Khusus: Uji Coba Unggah Revisi Overwrite\n\nPenjelasan materi revisi setelah overwrite berhasil.';

  try {
    // 1. First upload
    const res1 = await fetch(`http://localhost:${port}/api/admin/explanations/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-key': ADMIN_KEY
      },
      body: JSON.stringify({
        subject_slug: testSubject,
        semester: 2,
        section: 'pre-uts',
        chapter_order: 1,
        topic_title: testTitle1,
        content: testContent1
      })
    });
    assert.strictEqual(res1.status, 200);

    // 2. Overwrite upload with new title and content
    const res2 = await fetch(`http://localhost:${port}/api/admin/explanations/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-key': ADMIN_KEY
      },
      body: JSON.stringify({
        subject_slug: testSubject,
        semester: 2,
        section: 'pre-uts',
        chapter_order: 1,
        topic_title: testTitle2,
        content: testContent2
      })
    });
    assert.strictEqual(res2.status, 200);
    const data = await res2.json();
    assert.strictEqual(data.success, true);
    assert.strictEqual(data.chapter.topic_title, testTitle2);

    // Verify in SQLite
    const row = db.prepare('SELECT * FROM explanations WHERE subject_slug = ? AND semester = 2 AND chapter_order = ?').get(testSubject, 1);
    assert.ok(row);
    assert.strictEqual(row.topic_title, testTitle2);
    assert.ok(row.content_markdown.includes('setelah overwrite berhasil.'));

    // Verify on disk: exactly one file for order 01
    const files = fs.readdirSync(targetDir);
    const ch1Files = files.filter(f => f.startsWith('01-'));
    assert.strictEqual(ch1Files.length, 1);
    const writtenContent = fs.readFileSync(path.join(targetDir, ch1Files[0]), 'utf8');
    const parsed = parseFrontmatter(writtenContent);
    assert.strictEqual(parsed.metadata.topic_title, testTitle2);
    assert.strictEqual(parsed.metadata.chapter_order, 1);
    assert.ok(parsed.content.includes('setelah overwrite berhasil.'));
  } finally {
    // Cleanup so test directory and subject are removed
    try {
      db.prepare('DELETE FROM explanations WHERE subject_slug = ?').run(testSubject);
      db.prepare('DELETE FROM subjects WHERE slug = ?').run(testSubject);
      if (fs.existsSync(targetDir)) {
        fs.rmSync(targetDir, { recursive: true, force: true });
      }
    } catch (e) {
      // ignore cleanup errors
    }
    server.close();
  }
});
