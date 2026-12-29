const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const path = require('path');
const fs = require('fs');
const db = require('../db/database');
const syncMaterials = require('../../scripts/sync-materials');
const {
  VALID_SECTIONS,
  slugifyTitle,
  extractFirstHeading,
  buildDeterministicChapterId,
  buildChapterFilename,
  buildChapterRecord,
  parseFrontmatter,
  serializeMarkdownWithFrontmatter
} = require('../lib/markdownHelper');
const { createMultipartParser, parseMultipartFormData } = require('../lib/multipartHelper');
const { formatBytes, ALLOWED_EXTS } = require('../../scripts/sync-materials');

const parseMaterialMultipart = createMultipartParser({ maxBytes: 50 * 1024 * 1024 }); // 50MB for PDFs/PPTs
const MATERIALS_STORAGE_ROOT = path.resolve(__dirname, '..', 'storage', 'materials');

const { JWT_SECRET, ADMIN_SECRET } = require('../lib/userAuth');

function adminAuth(req, res, next) {
  // 1. Check Bearer JWT token
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.split(' ')[1];
    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      if (decoded && decoded.role === 'admin') {
        req.user = decoded;
        return next();
      }
      // If the authenticated user is a student, immediately reject
      return res.status(403).json({ error: 'Akses ditolak: Akun Anda bukan administrator.' });
    } catch (e) {
      // Invalid/expired token
    }
  }

  // 2. Check X-Admin-Key header for system/automation access
  const headerKey = req.headers['x-admin-key'];
  if (headerKey && ADMIN_SECRET && headerKey === ADMIN_SECRET) {
    return next();
  }

  // 3. Allow query parameter only for GET /backup downloads with admin key
  if (req.method === 'GET' && req.path === '/backup' && req.query.admin_key && req.query.admin_key === ADMIN_SECRET) {
    return next();
  }

  return res.status(403).json({ error: 'Akses ditolak: Memerlukan login akun administrator.' });
}

router.use(adminAuth);

router.get('/questions', (req, res) => {
  const { subject } = req.query;
  let stmt = 'SELECT * FROM questions';
  const params = [];
  if (subject) {
    stmt += ' WHERE subject_slug = ?';
    params.push(subject);
  }
  stmt += ' ORDER BY id DESC';

  const rows = db.prepare(stmt).all(...params).map(r => ({
    ...r,
    options: JSON.parse(r.options_json)
  }));
  res.json({ questions: rows });
});

router.post('/questions', (req, res) => {
  const { subject_slug, subtopic, question_text, code_snippet, options, correct_index, explanation, points } = req.body;

  if (!subject_slug || !question_text || !Array.isArray(options) || correct_index === undefined) {
    return res.status(400).json({ error: 'Data soal tidak lengkap.' });
  }

  const id = `q_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
  db.prepare(`
    INSERT INTO questions (id, subject_slug, subtopic, question_text, code_snippet, options_json, correct_index, explanation, points)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    subject_slug,
    subtopic || 'Umum',
    question_text,
    code_snippet || null,
    JSON.stringify(options),
    correct_index,
    explanation || '',
    points || 10
  );

  res.status(201).json({ success: true, id, message: 'Soal berhasil ditambahkan.' });
});

router.put('/questions/:id', (req, res) => {
  const { id } = req.params;
  const { subtopic, question_text, code_snippet, options, correct_index, explanation, points } = req.body;

  const existing = db.prepare('SELECT id FROM questions WHERE id = ?').get(id);
  if (!existing) {
    return res.status(404).json({ error: 'Soal tidak ditemukan.' });
  }

  db.prepare(`
    UPDATE questions SET
      subtopic = COALESCE(?, subtopic),
      question_text = COALESCE(?, question_text),
      code_snippet = ?,
      options_json = COALESCE(?, options_json),
      correct_index = COALESCE(?, correct_index),
      explanation = COALESCE(?, explanation),
      points = COALESCE(?, points)
    WHERE id = ?
  `).run(
    subtopic,
    question_text,
    code_snippet !== undefined ? code_snippet : null,
    options ? JSON.stringify(options) : null,
    correct_index,
    explanation,
    points,
    id
  );

  res.json({ success: true, message: 'Soal berhasil diperbarui.' });
});

router.delete('/questions/:id', (req, res) => {
  const { id } = req.params;
  const result = db.prepare('DELETE FROM questions WHERE id = ?').run(id);
  if (result.changes === 0) {
    return res.status(404).json({ error: 'Soal tidak ditemukan.' });
  }
  res.json({ success: true, message: 'Soal berhasil dihapus.' });
});

// ==========================================
// QUESTION REPORTS MANAGEMENT
// ==========================================

router.get('/reports', (req, res) => {
  const subject = typeof req.query.subject === 'string' ? req.query.subject.trim() : '';
  let stmt = `
    SELECT
      r.id,
      r.question_id,
      r.subject_slug,
      r.reason,
      r.user_id,
      r.created_at,
      s.name AS subject_name,
      q.subtopic AS question_subtopic,
      q.question_text,
      q.code_snippet,
      q.options_json,
      q.correct_index,
      q.explanation,
      q.points,
      u.name AS reporter_name,
      u.nim_or_email AS reporter_nim
    FROM question_reports r
    LEFT JOIN subjects s ON s.slug = r.subject_slug
    LEFT JOIN questions q ON q.id = r.question_id
    LEFT JOIN users u ON u.id = r.user_id
  `;
  const params = [];
  if (subject) {
    stmt += ' WHERE r.subject_slug = ?';
    params.push(subject);
  }
  stmt += ' ORDER BY r.created_at DESC, r.rowid DESC';

  const rows = db.prepare(stmt).all(...params).map(({ options_json, ...rest }) => {
    let options = null;
    if (typeof options_json === 'string') {
      try {
        const parsed = JSON.parse(options_json);
        if (Array.isArray(parsed)) options = parsed;
      } catch {
        options = null;
      }
    }
    return { ...rest, options };
  });

  res.json({ reports: rows });
});

router.delete('/reports/:id', (req, res) => {
  const { id } = req.params;
  const result = db.prepare('DELETE FROM question_reports WHERE id = ?').run(id);
  if (result.changes === 0) {
    return res.status(404).json({ error: 'Laporan soal tidak ditemukan.' });
  }
  res.json({ success: true, message: 'Laporan soal berhasil dihapus.' });
});

// ==========================================
// USER DATABASE MANAGEMENT
// ==========================================

router.get('/users', (req, res) => {
  const users = db.prepare(`
    SELECT u.id, u.nim_or_email, u.name, u.role, u.created_at,
           (SELECT COUNT(*) FROM quiz_sessions qs WHERE qs.user_id = u.id) as quiz_count,
           COALESCE((SELECT ROUND(AVG(qs.score)) FROM quiz_sessions qs WHERE qs.user_id = u.id), 0) as avg_score
    FROM users u
    ORDER BY u.created_at DESC
  `).all();
  res.json({ users });
});

router.post('/users', (req, res) => {
  const { nim_or_email, name, password, role } = req.body;
  if (!nim_or_email || !name || !password) {
    return res.status(400).json({ error: 'NIM/Email, Nama, dan Password wajib diisi.' });
  }

  const existing = db.prepare('SELECT id FROM users WHERE nim_or_email = ?').get(nim_or_email);
  if (existing) {
    return res.status(409).json({ error: 'NIM atau Email tersebut sudah terdaftar.' });
  }

  const id = `usr_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
  const passwordHash = bcrypt.hashSync(password, 10);

  db.prepare(`
    INSERT INTO users (id, nim_or_email, name, password_hash, role)
    VALUES (?, ?, ?, ?, ?)
  `).run(id, nim_or_email, name, passwordHash, role || 'student');

  res.status(201).json({ success: true, id, message: 'Pengguna berhasil ditambahkan.' });
});

router.put('/users/:id', (req, res) => {
  const { id } = req.params;
  const { nim_or_email, name, role, password } = req.body;

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!user) {
    return res.status(404).json({ error: 'Pengguna tidak ditemukan.' });
  }

  let passwordHash = user.password_hash;
  if (password && password.trim().length > 0) {
    passwordHash = bcrypt.hashSync(password.trim(), 10);
  }

  db.prepare(`
    UPDATE users SET
      nim_or_email = COALESCE(?, nim_or_email),
      name = COALESCE(?, name),
      role = COALESCE(?, role),
      password_hash = ?
    WHERE id = ?
  `).run(
    nim_or_email,
    name,
    role,
    passwordHash,
    id
  );

  res.json({ success: true, message: 'Data pengguna berhasil diperbarui.' });
});

router.delete('/users/:id', (req, res) => {
  const { id } = req.params;
  db.prepare('DELETE FROM quiz_sessions WHERE user_id = ?').run(id);
  const result = db.prepare('DELETE FROM users WHERE id = ?').run(id);
  if (result.changes === 0) {
    return res.status(404).json({ error: 'Pengguna tidak ditemukan.' });
  }
  res.json({ success: true, message: 'Pengguna dan riwayat ujiannya berhasil dihapus.' });
});

router.post('/sync-materials', (req, res) => {
  try {
    const synced = syncMaterials();
    res.json({ success: true, syncedCount: synced.length, files: synced });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/backup', (req, res) => {
  const backup = {
    exportedAt: new Date().toISOString(),
    subjects: db.prepare('SELECT * FROM subjects').all(),
    explanations: db.prepare('SELECT * FROM explanations').all(),
    questions: db.prepare('SELECT * FROM questions').all(),
    materials: db.prepare('SELECT * FROM materials').all()
  };

  res.setHeader('Content-Disposition', 'attachment; filename="studyhub-backup.json"');
  res.json(backup);
});

router.post('/restore', (req, res) => {
  const { subjects, explanations, questions, materials } = req.body;

  if (!subjects || !questions) {
    return res.status(400).json({ error: 'Format berkas backup tidak valid.' });
  }

  const restoreTx = db.transaction(() => {
    if (Array.isArray(subjects)) {
      const insSubj = db.prepare(`
        INSERT OR REPLACE INTO subjects
        (id, slug, name, icon, accent, description, order_index, semester, section, code, is_available, status_badge)
        VALUES (@id, @slug, @name, @icon, @accent, @description, @order_index, @semester, @section, @code, @is_available, @status_badge)
      `);
      for (const s of subjects) {
        insSubj.run({
          semester: 1,
          section: 'pre-uts',
          code: '',
          is_available: 1,
          status_badge: '',
          ...s,
          is_available: s.is_available === undefined ? 1 : (s.is_available ? 1 : 0)
        });
      }
    }
    if (Array.isArray(explanations)) {
      const insExp = db.prepare(`
        INSERT OR REPLACE INTO explanations 
        (id, subject_slug, semester, section, topic_title, chapter_order, content_markdown)
        VALUES (@id, @subject_slug, @semester, @section, @topic_title, @chapter_order, @content_markdown)
      `);
      for (const e of explanations) {
        insExp.run({
          semester: 1,
          section: 'pre-uts',
          ...e
        });
      }
    }
    if (Array.isArray(questions)) {
      const insQ = db.prepare('INSERT OR REPLACE INTO questions VALUES (@id, @subject_slug, @subtopic, @question_text, @code_snippet, @options_json, @correct_index, @explanation, @points)');
      for (const q of questions) insQ.run(q);
    }
    if (Array.isArray(materials)) {
      const insMat = db.prepare('INSERT OR REPLACE INTO materials VALUES (@id, @subject_slug, @title, @filename, @file_size, @file_format, @file_path, @uploaded_at)');
      for (const m of materials) insMat.run(m);
    }
  });

  try {
    restoreTx();
    res.json({ success: true, message: 'Database berhasil dipulihkan dari backup.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/explanations/upload', parseMultipartFormData, (req, res) => {
  const {
    subject_slug,
    semester: rawSemester,
    section: rawSection,
    chapter_order: rawOrder,
    topic_title: rawTitle,
    content: bodyRawContent
  } = req.body || {};

  const uploadedFile = req.uploadedFile || null;
  if (uploadedFile && uploadedFile.filename) {
    const lowerName = uploadedFile.filename.toLowerCase();
    if (!lowerName.endsWith('.md') && !lowerName.endsWith('.markdown')) {
      return res.status(400).json({ error: 'Berkas yang diunggah harus berekstensi .md atau .markdown.' });
    }
  }

  const rawContent = bodyRawContent || (uploadedFile ? uploadedFile.content : '');

  if (!subject_slug || !rawContent) {
    return res.status(400).json({ error: 'Parameter subject_slug dan content wajib diisi.' });
  }

  // Validate subject_slug against subjects table
  const subjectExists = db.prepare('SELECT 1 FROM subjects WHERE slug = ?').get(subject_slug);
  if (!subjectExists) {
    return res.status(400).json({ error: `Mata kuliah "${subject_slug}" tidak valid atau tidak terdaftar.` });
  }

  const semester = Number(rawSemester) || 1;
  const section = (rawSection || 'pre-uts').trim().toLowerCase();
  if (!VALID_SECTIONS.includes(section)) {
    return res.status(400).json({ error: 'Section harus "pre-uts" atau "post-uts".' });
  }
  if (semester < 1 || semester > 4) {
    return res.status(400).json({ error: 'Semester harus antara 1 dan 4.' });
  }

  // Parse if rawContent itself contains frontmatter
  const { metadata: existingMeta, content: bodyContent } = parseFrontmatter(rawContent);

  // Extract fallback order from uploaded filename prefix (e.g. "03-judul.md") if needed
  let filenameOrder = null;
  if (uploadedFile && uploadedFile.filename) {
    const orderMatch = path.basename(uploadedFile.filename).match(/^(\d+)[-_]/);
    if (orderMatch) {
      filenameOrder = parseInt(orderMatch[1], 10);
    }
  }

  const chapter_order = Number(rawOrder || existingMeta.chapter_order || filenameOrder) || 1;
  const headingTitle = extractFirstHeading(bodyContent);
  const topic_title = (rawTitle || existingMeta.topic_title || headingTitle || '').trim() || `Bab ${chapter_order}`;

  // Resolve existing record & deterministic ID BEFORE disk write to guarantee ID alignment.
  // Never trust an arbitrary frontmatter id over the slot's existing DB row or deterministic ID,
  // so an uploaded file cannot overwrite a different chapter's primary key.
  const existingRow = db.prepare(`
    SELECT id FROM explanations
    WHERE subject_slug = ? AND chapter_order = ? AND semester = ? AND section = ?
  `).get(subject_slug, chapter_order, semester, section);

  const deterministicId = buildDeterministicChapterId({ subject_slug, semester, section, chapter_order });
  const finalId = existingRow ? existingRow.id : deterministicId;

  // Target directory: server/db/data/md/semester-<N>/<section>/<subject_slug>
  const targetDir = path.join(__dirname, '..', 'db', 'data', 'md', `semester-${semester}`, section, subject_slug);
  fs.mkdirSync(targetDir, { recursive: true });

  // Clean up any existing file with the same chapter_order prefix (handles overwrites where title/slug changed)
  const orderPrefix = `${String(chapter_order).padStart(2, '0')}-`;
  const existingFiles = fs.readdirSync(targetDir);
  for (const f of existingFiles) {
    if (f.startsWith(orderPrefix) && f.endsWith('.md')) {
      try {
        fs.unlinkSync(path.join(targetDir, f));
      } catch (e) {
        console.warn(`Could not remove old file ${f}:`, e.message);
      }
    }
  }

  // Create clean markdown with normalized frontmatter
  const { metadata: normalizedMetadata, chapter } = buildChapterRecord({
    id: finalId,
    subject_slug,
    semester,
    section,
    chapter_order,
    topic_title,
    content_markdown: bodyContent
  });
  const normalizedMarkdown = serializeMarkdownWithFrontmatter(normalizedMetadata, chapter.content_markdown);

  const filename = buildChapterFilename(chapter_order, topic_title);
  const targetPath = path.join(targetDir, filename);
  fs.writeFileSync(targetPath, normalizedMarkdown, 'utf8');

  // Upsert into SQLite
  const upsertStmt = db.prepare(`
    INSERT OR REPLACE INTO explanations (id, subject_slug, semester, section, topic_title, chapter_order, content_markdown)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  upsertStmt.run(
    chapter.id,
    chapter.subject_slug,
    chapter.semester,
    chapter.section,
    chapter.topic_title,
    chapter.chapter_order,
    chapter.content_markdown
  );

  res.json({
    success: true,
    message: `Bab berhasil disimpan dan diperbarui (Bab ${chapter_order}: ${topic_title}).`,
    chapter
  });
});

// ==========================================
// LEARNING MATERIALS UPLOAD & DELETE
// ==========================================

router.post('/materials/upload', parseMaterialMultipart, (req, res) => {
  const { subject_slug, title: rawTitle } = req.body || {};
  const uploadedFile = req.uploadedFile || null;

  if (!subject_slug || !uploadedFile || !uploadedFile.buffer) {
    return res.status(400).json({ error: 'Parameter subject_slug dan berkas materi wajib diisi.' });
  }

  const subjectExists = db.prepare('SELECT 1 FROM subjects WHERE slug = ?').get(subject_slug);
  if (!subjectExists) {
    return res.status(400).json({ error: `Mata kuliah "${subject_slug}" tidak valid atau tidak terdaftar.` });
  }

  const originalName = path.basename(uploadedFile.filename || '').replace(/[\0<>:"/\\|?*]+/g, '_').trim();
  if (!originalName) {
    return res.status(400).json({ error: 'Nama berkas tidak valid.' });
  }

  const ext = path.extname(originalName).toLowerCase().replace('.', '');
  if (!ext || !ALLOWED_EXTS.has(ext)) {
    return res.status(400).json({
      error: `Format berkas .${ext || '?'} tidak didukung. Gunakan: ${Array.from(ALLOWED_EXTS).join(', ').toUpperCase()}.`
    });
  }

  const subjectDir = path.resolve(MATERIALS_STORAGE_ROOT, subject_slug);
  if (!subjectDir.startsWith(MATERIALS_STORAGE_ROOT + path.sep)) {
    return res.status(400).json({ error: 'Slug mata kuliah tidak valid.' });
  }

  fs.mkdirSync(subjectDir, { recursive: true });
  const targetPath = path.join(subjectDir, originalName);
  fs.writeFileSync(targetPath, uploadedFile.buffer);

  const fileId = `mat_${subject_slug}_${originalName.replace(/[^a-zA-Z0-9]/g, '_')}`;
  const cleanDefaultTitle = originalName
    .replace(/\.[^/.]+$/, '')
    .replace(/[-_]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const title = (rawTitle || '').trim() || cleanDefaultTitle;
  const fileSize = formatBytes(uploadedFile.buffer.length);
  const fileFormat = ext.toUpperCase();
  const relPath = path.relative(path.join(__dirname, '..'), targetPath);

  db.prepare(`
    INSERT OR REPLACE INTO materials (id, subject_slug, title, filename, file_size, file_format, file_path)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(fileId, subject_slug, title, originalName, fileSize, fileFormat, relPath);

  const material = db.prepare('SELECT * FROM materials WHERE id = ?').get(fileId);

  res.status(201).json({
    success: true,
    message: `Materi "${title}" (${fileSize}) berhasil diunggah.`,
    material
  });
});

router.delete('/materials/:id', (req, res) => {
  const { id } = req.params;
  const existing = db.prepare('SELECT * FROM materials WHERE id = ?').get(id);
  if (!existing) {
    return res.status(404).json({ error: 'Berkas materi tidak ditemukan.' });
  }

  const absPath = path.resolve(__dirname, '..', existing.file_path);
  if (absPath.startsWith(MATERIALS_STORAGE_ROOT + path.sep) && fs.existsSync(absPath)) {
    try {
      fs.unlinkSync(absPath);
    } catch (err) {
      console.warn(`Could not delete material file ${absPath}:`, err.message);
    }
  }

  db.prepare('DELETE FROM materials WHERE id = ?').run(id);
  res.json({ success: true, message: `Materi "${existing.title}" berhasil dihapus.` });
});

// ==========================================
// SUBJECT MANAGEMENT (ADD / EDIT / DELETE)
// ==========================================

function formatSubjectRow(row) {
  if (!row) return null;
  const matCount = db.prepare('SELECT COUNT(*) as c FROM materials WHERE subject_slug = ?').get(row.slug).c;
  const expCount = db.prepare('SELECT COUNT(*) as c FROM explanations WHERE subject_slug = ?').get(row.slug).c;
  const qCount = db.prepare('SELECT COUNT(*) as c FROM questions WHERE subject_slug = ?').get(row.slug).c;
  return {
    ...row,
    semester: row.semester || 1,
    section: row.section || 'pre-uts',
    code: row.code || '',
    is_available: Boolean(row.is_available),
    status_badge: row.status_badge || '',
    materials_count: matCount,
    explanations_count: expCount,
    questions_count: qCount
  };
}

router.post('/subjects', (req, res) => {
  const {
    name,
    slug: rawSlug,
    code,
    description,
    semester: rawSemester,
    section: rawSection,
    icon,
    accent,
    is_available,
    status_badge,
    order_index
  } = req.body || {};

  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'Nama mata kuliah wajib diisi.' });
  }

  const semester = Number(rawSemester) || 1;
  if (semester < 1 || semester > 4) {
    return res.status(400).json({ error: 'Semester harus antara 1 dan 4.' });
  }

  const section = (rawSection || 'pre-uts').trim().toLowerCase().replace(/_/g, '-');
  if (!VALID_SECTIONS.includes(section)) {
    return res.status(400).json({ error: 'Section harus "pre-uts" atau "post-uts".' });
  }

  const slug = slugifyTitle(rawSlug || name);
  if (!slug || slug === 'untitled') {
    return res.status(400).json({ error: 'Slug mata kuliah tidak valid.' });
  }

  const duplicate = db.prepare('SELECT id FROM subjects WHERE slug = ?').get(slug);
  if (duplicate) {
    return res.status(409).json({ error: `Mata kuliah dengan slug "${slug}" sudah ada.` });
  }

  const maxOrderRow = db.prepare(
    'SELECT COALESCE(MAX(order_index), 0) as maxOrder FROM subjects WHERE semester = ? AND section = ?'
  ).get(semester, section);
  const resolvedOrder = Number(order_index) || (maxOrderRow.maxOrder + 1);

  const id = `subj_${slug.replace(/-/g, '_')}_${Date.now().toString(36)}`;
  const availableInt = is_available === undefined ? 1 : (is_available ? 1 : 0);

  db.prepare(`
    INSERT INTO subjects (id, slug, name, icon, accent, description, order_index, semester, section, code, is_available, status_badge)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    slug,
    name.trim(),
    (icon || 'BookOpen').trim(),
    (accent || 'emerald').trim(),
    (description || '').trim() || `Materi dan latihan CBT untuk ${name.trim()}.`,
    resolvedOrder,
    semester,
    section,
    (code || '').trim().toUpperCase(),
    availableInt,
    (status_badge || '').trim()
  );

  const created = db.prepare('SELECT * FROM subjects WHERE id = ?').get(id);
  res.status(201).json({
    success: true,
    message: `Mata kuliah "${created.name}" berhasil ditambahkan.`,
    subject: formatSubjectRow(created)
  });
});

router.put('/subjects/:id', (req, res) => {
  const { id } = req.params;
  const existing = db.prepare('SELECT * FROM subjects WHERE id = ?').get(id);
  if (!existing) {
    return res.status(404).json({ error: 'Mata kuliah tidak ditemukan.' });
  }

  const {
    name,
    code,
    description,
    semester: rawSemester,
    section: rawSection,
    icon,
    accent,
    is_available,
    status_badge,
    order_index
  } = req.body || {};

  const semester = rawSemester !== undefined ? Number(rawSemester) : (existing.semester || 1);
  if (semester < 1 || semester > 4) {
    return res.status(400).json({ error: 'Semester harus antara 1 dan 4.' });
  }

  const section = rawSection !== undefined
    ? String(rawSection).trim().toLowerCase().replace(/_/g, '-')
    : (existing.section || 'pre-uts');
  if (!VALID_SECTIONS.includes(section)) {
    return res.status(400).json({ error: 'Section harus "pre-uts" atau "post-uts".' });
  }

  const nextName = name !== undefined ? String(name).trim() : existing.name;
  if (!nextName) {
    return res.status(400).json({ error: 'Nama mata kuliah tidak boleh kosong.' });
  }

  const nextAvailable = is_available !== undefined ? (is_available ? 1 : 0) : existing.is_available;

  db.prepare(`
    UPDATE subjects SET
      name = ?,
      code = ?,
      description = ?,
      semester = ?,
      section = ?,
      icon = ?,
      accent = ?,
      is_available = ?,
      status_badge = ?,
      order_index = ?
    WHERE id = ?
  `).run(
    nextName,
    code !== undefined ? String(code).trim().toUpperCase() : (existing.code || ''),
    description !== undefined ? String(description).trim() : existing.description,
    semester,
    section,
    icon !== undefined ? String(icon).trim() : existing.icon,
    accent !== undefined ? String(accent).trim() : existing.accent,
    nextAvailable,
    status_badge !== undefined ? String(status_badge).trim() : (existing.status_badge || ''),
    order_index !== undefined ? Number(order_index) : existing.order_index,
    id
  );

  const updated = db.prepare('SELECT * FROM subjects WHERE id = ?').get(id);
  res.json({
    success: true,
    message: `Mata kuliah "${updated.name}" berhasil diperbarui.`,
    subject: formatSubjectRow(updated)
  });
});

router.delete('/subjects/:id', (req, res) => {
  const { id } = req.params;
  const existing = db.prepare('SELECT * FROM subjects WHERE id = ?').get(id);
  if (!existing) {
    return res.status(404).json({ error: 'Mata kuliah tidak ditemukan.' });
  }

  db.prepare('DELETE FROM subjects WHERE id = ?').run(id);
  res.json({
    success: true,
    message: `Mata kuliah "${existing.name}" berhasil dihapus.`
  });
});

module.exports = router;
