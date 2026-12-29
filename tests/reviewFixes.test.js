const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const http = require('http');

const adminRoutes = require('../server/routes/admin');
const apiRoutes = require('../server/routes/api');
const db = require('../server/db/database');
const { parseFrontmatter, serializeMarkdownWithFrontmatter, extractFirstHeading } = require('../server/lib/markdownHelper');
const { loadAllExplanations } = require('../server/db/explanationsData');
const seedDatabase = require('../server/db/seeders');

const { ADMIN_SECRET: ADMIN_KEY } = require('../server/lib/userAuth');

function createTestServer() {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api', apiRoutes);
  app.use('/api/admin', adminRoutes);
  return app;
}

test('POST /api/admin/explanations/upload rejects invalid subject_slug', async () => {
  const app = createTestServer();
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, resolve));
  const port = server.address().port;

  try {
    const res = await fetch(`http://localhost:${port}/api/admin/explanations/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-key': ADMIN_KEY
      },
      body: JSON.stringify({
        subject_slug: 'invalid_subject_xyz',
        chapter_order: 1,
        topic_title: 'Bad Subject Test',
        content: '# Test'
      })
    });

    assert.strictEqual(res.status, 400);
    const data = await res.json();
    assert.ok(data.error.includes('Mata kuliah'));
  } finally {
    server.close();
  }
});

test('POST /api/admin/restore succeeds with explanations lacking semester/section columns', async () => {
  const app = createTestServer();
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, resolve));
  const port = server.address().port;

  const testSubjSlug = 'test_restore_subj';

  try {
    const backupPayload = {
      subjects: [{
        id: 'subj_test_restore',
        slug: testSubjSlug,
        name: 'Test Restore Subject',
        icon: 'Code2',
        accent: 'emerald',
        description: 'Testing restore',
        order_index: 99
      }],
      explanations: [{
        id: 'exp_test_restore_ch1',
        subject_slug: testSubjSlug,
        topic_title: 'Bab 1 Test',
        chapter_order: 1,
        content_markdown: '# Content'
      }],
      questions: [],
      materials: []
    };

    const res = await fetch(`http://localhost:${port}/api/admin/restore`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-key': ADMIN_KEY
      },
      body: JSON.stringify(backupPayload)
    });

    assert.strictEqual(res.status, 200);
    const data = await res.json();
    assert.strictEqual(data.success, true);
  } finally {
    try {
      db.prepare('DELETE FROM explanations WHERE subject_slug = ?').run(testSubjSlug);
      db.prepare('DELETE FROM subjects WHERE slug = ?').run(testSubjSlug);
    } catch (e) {}
    server.close();
  }
});

test('parseFrontmatter unescapes inner quotes from serialized markdown', () => {
  const meta = {
    id: 'test_quotes',
    topic_title: 'Modul "PHP" & \'Web\''
  };
  const serialized = serializeMarkdownWithFrontmatter(meta, '# Hello');
  const parsed = parseFrontmatter(serialized);
  assert.strictEqual(parsed.metadata.topic_title, 'Modul "PHP" & \'Web\'');
});

test('POST /api/admin/explanations/upload ignores foreign frontmatter id to prevent overwriting another chapter', async () => {
  const app = createTestServer();
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, resolve));
  const port = server.address().port;

  const testSubject = 'id_collision_test_subj';
  db.prepare(`
    INSERT OR REPLACE INTO subjects (id, slug, name, icon, accent, description, order_index)
    VALUES ('subj_id_collision_test', ?, 'ID Collision Test', 'Code2', 'emerald', 'Desc', 998)
  `).run(testSubject);

  const targetDir = path.join(__dirname, `../server/db/data/md/semester-2/pre-uts/${testSubject}`);

  try {
    // Upload Chapter 1 first
    const res1 = await fetch(`http://localhost:${port}/api/admin/explanations/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({
        subject_slug: testSubject,
        semester: 2,
        section: 'pre-uts',
        chapter_order: 1,
        topic_title: 'Bab Satu Asli',
        content: '# Bab Satu Asli\n\nIsi bab satu tidak boleh tertimpa.'
      })
    });
    assert.strictEqual(res1.status, 200);
    const data1 = await res1.json();

    // Upload Chapter 2 whose frontmatter mistakenly contains Chapter 1's id
    const res2 = await fetch(`http://localhost:${port}/api/admin/explanations/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({
        subject_slug: testSubject,
        semester: 2,
        section: 'pre-uts',
        chapter_order: 2,
        topic_title: 'Bab Dua Baru',
        content: `---\nid: ${data1.chapter.id}\n---\n\n# Bab Dua Baru\n\nIsi bab dua.`
      })
    });
    assert.strictEqual(res2.status, 200);
    const data2 = await res2.json();

    assert.notStrictEqual(data2.chapter.id, data1.chapter.id, 'Chapter 2 must not hijack Chapter 1 ID');
    assert.strictEqual(data2.chapter.id, `exp_${testSubject}_s2_pre-uts_ch2`);

    const rows = db.prepare('SELECT * FROM explanations WHERE subject_slug = ? ORDER BY chapter_order ASC').all(testSubject);
    assert.strictEqual(rows.length, 2, 'Both Chapter 1 and Chapter 2 should exist in SQLite');
    assert.strictEqual(rows[0].topic_title, 'Bab Satu Asli');
    assert.strictEqual(rows[1].topic_title, 'Bab Dua Baru');
  } finally {
    try {
      db.prepare('DELETE FROM explanations WHERE subject_slug = ?').run(testSubject);
      db.prepare('DELETE FROM subjects WHERE slug = ?').run(testSubject);
      if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
    } catch (e) {}
    server.close();
  }
});

test('POST /api/admin/explanations/upload accepts multipart/form-data and auto-extracts topic_title from first # heading', async () => {
  const app = createTestServer();
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, resolve));
  const port = server.address().port;

  const testSubject = 'multipart_test_subj';
  db.prepare(`
    INSERT OR REPLACE INTO subjects (id, slug, name, icon, accent, description, order_index)
    VALUES ('subj_multipart_test', ?, 'Multipart Test', 'Code2', 'emerald', 'Desc', 997)
  `).run(testSubject);

  const targetDir = path.join(__dirname, `../server/db/data/md/semester-2/post-uts/${testSubject}`);

  try {
    const form = new FormData();
    form.append('subject_slug', testSubject);
    form.append('semester', '2');
    form.append('section', 'post-uts');
    form.append('file', new Blob(['# Judul Otomatis dari Heading\n\nIsi materi multipart form-data.'], { type: 'text/markdown' }), '03-auto-title.md');

    const res = await fetch(`http://localhost:${port}/api/admin/explanations/upload`, {
      method: 'POST',
      headers: { 'x-admin-key': ADMIN_KEY },
      body: form
    });

    assert.strictEqual(res.status, 200);
    const data = await res.json();
    assert.strictEqual(data.success, true);
    assert.strictEqual(data.chapter.chapter_order, 3);
    assert.strictEqual(data.chapter.topic_title, 'Judul Otomatis dari Heading');
    assert.strictEqual(data.chapter.section, 'post-uts');
    assert.strictEqual(extractFirstHeading('# Judul Otomatis dari Heading\n\nBody'), 'Judul Otomatis dari Heading');
  } finally {
    try {
      db.prepare('DELETE FROM explanations WHERE subject_slug = ?').run(testSubject);
      db.prepare('DELETE FROM subjects WHERE slug = ?').run(testSubject);
      if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
    } catch (e) {}
    server.close();
  }
});

test('loadAllExplanations logs a warning and returns [] when target directory does not exist', () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const missingDir = path.join(__dirname, '../server/db/data/__nonexistent_md_dir__');
    const result = loadAllExplanations(missingDir);
    assert.deepStrictEqual(result, []);
    assert.ok(warnings.some(w => w.includes('Markdown directory not found')), 'Expected clear warning when directory is missing');
  } finally {
    console.warn = originalWarn;
  }
});

test('seedDatabase dynamically picks up new markdown files created at runtime', () => {
  const testSubject = 'dynamic_seed_test_subj';
  const targetDir = path.join(__dirname, `../server/db/data/md/semester-4/post-uts/${testSubject}`);
  const targetFile = path.join(targetDir, '01-runtime-bab.md');

  db.prepare(`
    INSERT OR REPLACE INTO subjects (id, slug, name, icon, accent, description, order_index)
    VALUES ('subj_dynamic_seed_test', ?, 'Dynamic Seed Test', 'Code2', 'emerald', 'Desc', 996)
  `).run(testSubject);

  try {
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(
      targetFile,
      serializeMarkdownWithFrontmatter(
        {
          id: `exp_${testSubject}_s4_post-uts_ch1`,
          subject_slug: testSubject,
          semester: 4,
          section: 'post-uts',
          chapter_order: 1,
          topic_title: 'Runtime Dynamic Chapter'
        },
        '# Runtime Dynamic Chapter\n\nKonten dibuat saat runtime.'
      ),
      'utf8'
    );

    seedDatabase();

    const row = db.prepare('SELECT * FROM explanations WHERE subject_slug = ? AND chapter_order = 1').get(testSubject);
    assert.ok(row, 'seedDatabase should seed markdown files added after module load');
    assert.strictEqual(row.topic_title, 'Runtime Dynamic Chapter');
  } finally {
    try {
      db.prepare('DELETE FROM explanations WHERE subject_slug = ?').run(testSubject);
      db.prepare('DELETE FROM subjects WHERE slug = ?').run(testSubject);
      if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
    } catch (e) {}
  }
});
