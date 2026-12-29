const bcrypt = require('bcryptjs');
const db = require('./database');
const subjects = require('./subjectsData');
const { loadAllExplanations } = require('./explanationsData');
const questions = require('./questionsData');

function seedDatabase(options = {}) {
  const explanations = loadAllExplanations();

  const insertSubjectIfMissing = db.prepare(`
    INSERT OR IGNORE INTO subjects (id, slug, name, icon, accent, description, order_index, semester, section, code, is_available, status_badge)
    VALUES (@id, @slug, @name, @icon, @accent, @description, @order_index, @semester, @section, @code, @is_available, @status_badge)
  `);

  const backfillSubjectMeta = db.prepare(`
    UPDATE subjects
    SET code = CASE WHEN code IS NULL OR code = '' THEN @code ELSE code END,
        semester = COALESCE(semester, @semester),
        section = COALESCE(section, @section),
        is_available = COALESCE(is_available, @is_available),
        status_badge = COALESCE(status_badge, @status_badge)
    WHERE slug = @slug
  `);

  const insertExplanation = db.prepare(`
    INSERT OR REPLACE INTO explanations (id, subject_slug, semester, section, topic_title, chapter_order, content_markdown)
    VALUES (@id, @subject_slug, @semester, @section, @topic_title, @chapter_order, @content_markdown)
  `);

  const insertQuestion = db.prepare(`
    INSERT INTO questions (id, subject_slug, subtopic, question_text, code_snippet, options_json, correct_index, explanation, points)
    VALUES (@id, @subject_slug, @subtopic, @question_text, @code_snippet, @options_json, @correct_index, @explanation, @points)
    ON CONFLICT(id) DO UPDATE SET
      subject_slug = excluded.subject_slug,
      subtopic = excluded.subtopic,
      question_text = excluded.question_text,
      code_snippet = excluded.code_snippet,
      options_json = excluded.options_json,
      correct_index = excluded.correct_index,
      explanation = excluded.explanation,
      points = excluded.points
  `);

  const seedTransaction = db.transaction(() => {
    const subjectsSeededMeta = db.prepare("SELECT value FROM app_meta WHERE key = 'subjects_v2_seeded'").get();
    const subjectCount = db.prepare('SELECT COUNT(*) as c FROM subjects').get().c;

    // Only seed default curriculum subjects once (or if DB is completely empty),
    // so admin edits and deletions via the web UI are preserved across server restarts.
    if (!subjectsSeededMeta || subjectCount === 0) {
      for (const subj of subjects) {
        const normalizedSubj = {
          semester: 1,
          section: 'pre-uts',
          code: '',
          is_available: 1,
          status_badge: '',
          ...subj
        };
        insertSubjectIfMissing.run(normalizedSubj);
        backfillSubjectMeta.run(normalizedSubj);
      }
      db.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('subjects_v2_seeded', '1')").run();
    }

    const activeSubjectSlugs = new Set(
      db.prepare('SELECT slug FROM subjects').all().map(s => s.slug)
    );

    for (const exp of explanations) {
      if (activeSubjectSlugs.has(exp.subject_slug)) {
        insertExplanation.run(exp);
      }
    }

    for (const q of questions) {
      if (activeSubjectSlugs.has(q.subject_slug)) {
        insertQuestion.run(q);
      }
    }

    const adminEmail = (process.env.ADMIN_EMAIL || 'usmanarul90@gmail.com').trim().toLowerCase();
    const adminPassword = process.env.ADMIN_PASSWORD || 'sixseven67';
    const adminHash = bcrypt.hashSync(adminPassword, 10);

    // Remove obsolete default admin
    db.prepare('DELETE FROM users WHERE LOWER(nim_or_email) = ?').run('admin@studyhub.local');

    const adminUser = db.prepare('SELECT id FROM users WHERE LOWER(nim_or_email) = ?').get(adminEmail);
    if (!adminUser) {
      db.prepare(`
        INSERT INTO users (id, nim_or_email, name, password_hash, role)
        VALUES (?, ?, ?, ?, 'admin')
      `).run('usr_admin_default', adminEmail, 'Administrator StudyHub', adminHash);
    } else {
      db.prepare(`
        UPDATE users SET password_hash = ?, role = 'admin' WHERE id = ?
      `).run(adminHash, adminUser.id);
    }
  });

  seedTransaction.immediate();
  const totalSubjects = db.prepare('SELECT COUNT(*) as c FROM subjects').get().c;
  console.log(`Database seeded: ${totalSubjects} subjects, ${explanations.length} chapters, ${questions.length} questions.`);

  if (!options.skipSync) {
    const syncMaterials = require('../../scripts/sync-materials');
    try {
      syncMaterials();
    } catch (err) {
      console.warn('Material auto-sync skipped:', err.message);
    }
  }
}

if (require.main === module) {
  seedDatabase();
}

module.exports = seedDatabase;
