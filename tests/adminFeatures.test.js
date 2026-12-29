const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const http = require('http');

const adminRoutes = require('../server/routes/admin');
const apiRoutes = require('../server/routes/api');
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

test('POST /api/admin/materials/upload & DELETE /api/admin/materials/:id preserve binary bytes and enforce admin auth', async () => {
  const app = createTestServer();
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, resolve));
  const port = server.address().port;

  const testSubject = 'mat_upload_test_subj';
  db.prepare(`
    INSERT OR REPLACE INTO subjects (id, slug, name, icon, accent, description, order_index, semester, section, code, is_available, status_badge)
    VALUES ('subj_mat_upload_test', ?, 'Material Upload Test', 'BookOpen', 'cyan', 'Desc', 995, 1, 'pre-uts', 'TI995', 1, '')
  `).run(testSubject);

  const storageDir = path.join(__dirname, '../server/storage/materials', testSubject);
  // Real binary bytes (including 0xFF, 0x00, 0x89, 0x50) that UTF-8 conversion would corrupt
  const binaryPdfBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x00, 0xff, 0xfe, 0x89, 0x50, 0x4e, 0x47]);

  try {
    // 1. Reject unauthenticated request
    const unauthForm = new FormData();
    unauthForm.append('subject_slug', testSubject);
    unauthForm.append('file', new Blob([binaryPdfBytes], { type: 'application/pdf' }), 'test-modul.pdf');
    const unauthRes = await fetch(`http://localhost:${port}/api/admin/materials/upload`, {
      method: 'POST',
      body: unauthForm
    });
    assert.strictEqual(unauthRes.status, 403);

    // 2. Upload binary PDF as admin
    const authForm = new FormData();
    authForm.append('subject_slug', testSubject);
    authForm.append('title', 'Slide Pertemuan 1 Binary');
    authForm.append('file', new Blob([binaryPdfBytes], { type: 'application/pdf' }), 'pertemuan-1.pdf');

    const uploadRes = await fetch(`http://localhost:${port}/api/admin/materials/upload`, {
      method: 'POST',
      headers: { 'x-admin-key': ADMIN_KEY },
      body: authForm
    });
    assert.strictEqual(uploadRes.status, 201);
    const uploadData = await uploadRes.json();
    assert.strictEqual(uploadData.success, true);
    assert.strictEqual(uploadData.material.title, 'Slide Pertemuan 1 Binary');
    assert.strictEqual(uploadData.material.file_format, 'PDF');

    // Verify exact binary bytes on disk
    const savedPath = path.join(storageDir, 'pertemuan-1.pdf');
    assert.strictEqual(fs.existsSync(savedPath), true);
    const diskBytes = fs.readFileSync(savedPath);
    assert.strictEqual(Buffer.compare(diskBytes, binaryPdfBytes), 0, 'Uploaded binary bytes must be identical on disk');

    // 3. Delete uploaded material
    const delRes = await fetch(`http://localhost:${port}/api/admin/materials/${encodeURIComponent(uploadData.material.id)}`, {
      method: 'DELETE',
      headers: { 'x-admin-key': ADMIN_KEY }
    });
    assert.strictEqual(delRes.status, 200);
    assert.strictEqual(fs.existsSync(savedPath), false, 'Deleted material file should be removed from disk');
    const dbRow = db.prepare('SELECT * FROM materials WHERE id = ?').get(uploadData.material.id);
    assert.strictEqual(dbRow, undefined);
  } finally {
    try {
      db.prepare('DELETE FROM materials WHERE subject_slug = ?').run(testSubject);
      db.prepare('DELETE FROM subjects WHERE slug = ?').run(testSubject);
      if (fs.existsSync(storageDir)) fs.rmSync(storageDir, { recursive: true, force: true });
    } catch (e) {}
    server.close();
  }
});

test('Admin Subject CRUD (POST / PUT / DELETE /api/admin/subjects) persists across seedDatabase()', async () => {
  const app = createTestServer();
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, resolve));
  const port = server.address().port;

  let createdId = null;

  try {
    // 1. Reject unauthenticated create
    const unauthRes = await fetch(`http://localhost:${port}/api/admin/subjects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Unauthorized MK', semester: 2, section: 'pre-uts' })
    });
    assert.strictEqual(unauthRes.status, 403);

    // 2. Create subject
    const createRes = await fetch(`http://localhost:${port}/api/admin/subjects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({
        name: 'Pengujian Otomatis',
        slug: 'pengujian-otomatis-test',
        code: 'TI999',
        description: 'Mata kuliah uji coba dinamis',
        semester: 2,
        section: 'post-uts',
        icon: 'Cpu',
        accent: 'amber',
        is_available: true
      })
    });
    assert.strictEqual(createRes.status, 201);
    const createdData = await createRes.json();
    createdId = createdData.subject.id;
    assert.strictEqual(createdData.subject.slug, 'pengujian-otomatis-test');
    assert.strictEqual(createdData.subject.semester, 2);
    assert.strictEqual(createdData.subject.section, 'post-uts');
    assert.strictEqual(createdData.subject.is_available, true);

    // 3. Edit subject
    const updateRes = await fetch(`http://localhost:${port}/api/admin/subjects/${encodeURIComponent(createdId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({
        name: 'Pengujian Otomatis (Revisi)',
        code: 'TI998',
        semester: 3,
        section: 'pre-uts',
        is_available: false,
        status_badge: 'Draft'
      })
    });
    assert.strictEqual(updateRes.status, 200);
    const updatedData = await updateRes.json();
    assert.strictEqual(updatedData.subject.name, 'Pengujian Otomatis (Revisi)');
    assert.strictEqual(updatedData.subject.semester, 3);
    assert.strictEqual(updatedData.subject.is_available, false);

    // 4. Verify seedDatabase() preserves admin-created/edited subjects
    seedDatabase({ skipSync: true });
    const afterSeed = db.prepare('SELECT * FROM subjects WHERE id = ?').get(createdId);
    assert.ok(afterSeed);
    assert.strictEqual(afterSeed.name, 'Pengujian Otomatis (Revisi)');

    // 5. Delete subject
    const delRes = await fetch(`http://localhost:${port}/api/admin/subjects/${encodeURIComponent(createdId)}`, {
      method: 'DELETE',
      headers: { 'x-admin-key': ADMIN_KEY }
    });
    assert.strictEqual(delRes.status, 200);
    createdId = null;

    const deletedRow = db.prepare('SELECT * FROM subjects WHERE slug = ?').get('pengujian-otomatis-test');
    assert.strictEqual(deletedRow, undefined);
  } finally {
    if (createdId) {
      try {
        db.prepare('DELETE FROM subjects WHERE id = ?').run(createdId);
      } catch (e) {}
    }
    server.close();
  }
});
