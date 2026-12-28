const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const rateLimit = require('express-rate-limit');
const db = require('../db/database');
const { getOptionalUser, requireUser } = require('../lib/userAuth');
const {
  awardPointsOnce,
  awardBestScorePoints,
  getUserProgressSummary,
  getLeaderboard
} = require('../lib/pointsService');
const {
  executeQuery,
  resetSandbox,
  getSchemaMetadata,
  checkExamAnswer,
  getUserSqlWorkspaceState,
  saveUserSqlProgress,
  clearUserTerminalHistory
} = require('../db/sqlSandboxEngine');
const { SQL_EXAM_QUESTIONS, getExamQuestionById } = require('../db/sqlExamCatalog');

const VALID_SQL_MODULE_IDS = new Set([
  'db-dasar',
  'inner-join',
  'left-right-join',
  'view',
  'subquery',
  'troubleshooting'
]);

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Generates a helpful non-spoiler concept hint from a CBT question's explanation
 * by masking literal matches of the correct option's key phrases.
 */
function buildNonSpoilerCbtHint(question) {
  const options = JSON.parse(question.options_json || '[]');
  const correctOpt = String(options[question.correct_index] || '').trim();
  let clue = String(question.explanation || '').trim();

  if (correctOpt && clue) {
    // Collect literal option text and sub-terms (e.g. "Definiteness (Kepastian)" -> ["Definiteness (Kepastian)", "Definiteness", "Kepastian"])
    const rawParts = [correctOpt];
    const parenSplit = correctOpt.split(/[()]/).map(s => s.trim()).filter(Boolean);
    for (const part of parenSplit) {
      if (part.length >= 3) rawParts.push(part);
    }
    // Sort longest first to mask full phrases cleanly
    const uniqueParts = [...new Set(rawParts)].sort((a, b) => b.length - a.length);
    for (const phrase of uniqueParts) {
      if (phrase.length >= 2) {
        const re = new RegExp(escapeRegExp(phrase), 'gi');
        clue = clue.replace(re, '[...]');
      }
    }
  }

  // Pick a deterministic wrong option index to eliminate for Hint Level 2 (50/50 helper)
  const wrongIndices = options
    .map((_, idx) => idx)
    .filter(idx => idx !== question.correct_index);
  let hash = 0;
  for (let i = 0; i < question.id.length; i++) {
    hash = (hash * 31 + question.id.charCodeAt(i)) % 997;
  }
  const eliminatedOptionIndex =
    wrongIndices.length > 0 ? wrongIndices[hash % wrongIndices.length] : -1;

  return {
    questionId: question.id,
    subtopic: question.subtopic,
    conceptHint: clue
      ? `Fokus pada topik "${question.subtopic}". ${clue}`
      : `Perhatikan kembali konsep inti pada subtopik "${question.subtopic}" dan eliminasi opsi yang bertentangan.`,
    eliminatedOptionIndex
  };
}

const phpLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Terlalu banyak permintaan eksekusi kode. Silakan tunggu 1 menit.' }
});

let activePhpExecutions = 0;
const MAX_CONCURRENT_PHP_EXECUTIONS = 4;

const sqlLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Terlalu banyak query SQL. Silakan tunggu sebentar.' }
});

router.get('/health', (req, res) => {
  res.json({
    ok: true,
    status: 'ok',
    service: 'studyhub-ti',
    timestamp: new Date().toISOString()
  });
});

router.get('/subjects', (req, res) => {
  const subjects = db.prepare(`
    SELECT * FROM subjects
    ORDER BY semester ASC, CASE section WHEN 'pre-uts' THEN 1 ELSE 2 END, order_index ASC, name ASC
  `).all();

  const enriched = subjects.map(s => {
    const matCount = db.prepare('SELECT COUNT(*) as c FROM materials WHERE subject_slug = ?').get(s.slug).c;
    const expCount = db.prepare('SELECT COUNT(*) as c FROM explanations WHERE subject_slug = ?').get(s.slug).c;
    const qCount = db.prepare('SELECT COUNT(*) as c FROM questions WHERE subject_slug = ?').get(s.slug).c;

    return {
      ...s,
      semester: s.semester || 1,
      section: s.section || 'pre-uts',
      code: s.code || '',
      is_available: s.is_available === undefined || s.is_available === null ? true : Boolean(s.is_available),
      status_badge: s.status_badge || '',
      materials_count: matCount,
      explanations_count: expCount,
      questions_count: qCount
    };
  });

  res.json({ subjects: enriched });
});

router.get('/materials/:subject', (req, res) => {
  const { subject } = req.params;
  const materials = db.prepare('SELECT * FROM materials WHERE subject_slug = ? ORDER BY title ASC').all(subject);
  res.json({ materials });
});

router.get('/materials/download/:id', (req, res) => {
  const { id } = req.params;
  const mat = db.prepare('SELECT * FROM materials WHERE id = ?').get(id);
  if (!mat) {
    return res.status(404).json({ error: 'File tidak ditemukan.' });
  }

  const absPath = path.join(__dirname, '..', mat.file_path);
  if (!fs.existsSync(absPath)) {
    return res.status(404).json({ error: 'Berkas fisik tidak ditemukan di server.' });
  }

  res.download(absPath, mat.filename);
});

router.get('/explanations/:subject', (req, res) => {
  const { subject } = req.params;
  const { semester, section } = req.query;

  let query = 'SELECT * FROM explanations WHERE subject_slug = ?';
  const params = [subject];

  if (semester) {
    query += ' AND semester = ?';
    params.push(Number(semester));
  }
  if (section) {
    query += ' AND section = ?';
    params.push(section.toLowerCase());
  }

  query += " ORDER BY semester ASC, CASE section WHEN 'pre-uts' THEN 1 ELSE 2 END, chapter_order ASC";
  const chapters = db.prepare(query).all(...params);
  res.json({ chapters });
});

router.get('/quiz/hint/:questionId', (req, res) => {
  const { questionId } = req.params;
  const q = db.prepare('SELECT * FROM questions WHERE id = ?').get(questionId);
  if (!q) {
    return res.status(404).json({ error: 'Soal CBT tidak ditemukan.' });
  }
  res.json(buildNonSpoilerCbtHint(q));
});

const reportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Terlalu banyak laporan soal. Silakan coba beberapa saat lagi.' }
});

router.post('/quiz/report', reportLimiter, (req, res) => {
  const { questionId, reason } = req.body || {};
  if (!questionId || typeof questionId !== 'string') {
    return res.status(400).json({ error: 'questionId wajib disertakan.' });
  }

  const question = db.prepare('SELECT id, subject_slug FROM questions WHERE id = ?').get(questionId);
  if (!question) {
    return res.status(404).json({ error: 'Soal CBT tidak ditemukan.' });
  }

  const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 1000) : '';
  if (!cleanReason) {
    return res.status(400).json({ error: 'Alasan laporan wajib diisi.' });
  }

  const authedUser = getOptionalUser(req);
  const reportId = `rep_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;

  try {
    db.prepare(
      'INSERT INTO question_reports (id, question_id, subject_slug, reason, user_id) VALUES (?, ?, ?, ?, ?)'
    ).run(reportId, question.id, question.subject_slug, cleanReason, authedUser ? authedUser.id : null);
  } catch {
    return res.status(500).json({ error: 'Gagal menyimpan laporan soal.' });
  }

  res.status(201).json({ success: true, message: 'Laporan soal berhasil dikirim.' });
});

router.get('/quiz/:subject', (req, res) => {
  const { subject } = req.params;
  const limit = parseInt(req.query.limit, 10) || 40;
  const mode = req.query.mode || 'exam';

  let questions = db.prepare('SELECT * FROM questions WHERE subject_slug = ?').all(subject);

  if (mode === 'exam') {
    questions = questions.sort(() => 0.5 - Math.random()).slice(0, limit);
  }

  const sanitized = questions.map(q => {
    const options = JSON.parse(q.options_json);
    const item = {
      id: q.id,
      subject_slug: q.subject_slug,
      subtopic: q.subtopic,
      question_text: q.question_text,
      code_snippet: q.code_snippet,
      options,
      points: q.points
    };

    if (mode === 'practice') {
      item.correct_index = q.correct_index;
      item.explanation = q.explanation;
    }

    return item;
  });

  res.json({ questions: sanitized, total: sanitized.length });
});

router.post('/quiz/evaluate', (req, res) => {
  const { subject_slug, answers, mode, time_spent_seconds, user_id, guest_name } = req.body;
  const authedUser = getOptionalUser(req);

  if (!subject_slug || !Array.isArray(answers)) {
    return res.status(400).json({ error: 'subject_slug dan answers wajib disertakan.' });
  }

  let totalPoints = 0;
  let earnedPoints = 0;
  let correctCount = 0;
  const breakdown = [];
  const topicStats = {};

  for (const item of answers) {
    const q = db.prepare('SELECT * FROM questions WHERE id = ?').get(item.questionId);
    if (!q) continue;

    totalPoints += q.points;
    const isCorrect = item.selectedOptionIndex === q.correct_index;

    if (isCorrect) {
      earnedPoints += q.points;
      correctCount++;
    }

    if (!topicStats[q.subtopic]) {
      topicStats[q.subtopic] = { total: 0, correct: 0 };
    }
    topicStats[q.subtopic].total++;
    if (isCorrect) topicStats[q.subtopic].correct++;

    breakdown.push({
      questionId: q.id,
      questionText: q.question_text,
      codeSnippet: q.code_snippet,
      subtopic: q.subtopic,
      selectedOptionIndex: item.selectedOptionIndex,
      correctIndex: q.correct_index,
      isCorrect,
      explanation: q.explanation,
      points: isCorrect ? q.points : 0
    });
  }

  const scorePercentage = totalPoints > 0 ? Math.round((earnedPoints / totalPoints) * 100) : 0;
  const isPassed = scorePercentage >= 70;

  const weakTopics = Object.keys(topicStats)
    .filter(t => (topicStats[t].correct / topicStats[t].total) < 0.7)
    .map(t => ({
      topic: t,
      accuracy: Math.round((topicStats[t].correct / topicStats[t].total) * 100),
      total: topicStats[t].total,
      correct: topicStats[t].correct
    }));

  const sessionId = `qs_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
  const effectiveUserId = authedUser ? authedUser.id : user_id || null;
  const effectiveName = authedUser ? authedUser.name : guest_name || 'Tamu Mahasiswa';

  db.prepare(`
    INSERT INTO quiz_sessions (id, user_id, guest_name, subject_slug, mode, score, total_questions, correct_count, time_spent_seconds)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    sessionId,
    effectiveUserId,
    effectiveName,
    subject_slug,
    mode || 'exam',
    scorePercentage,
    answers.length,
    correctCount,
    time_spent_seconds || 0
  );

  // Award verified leaderboard points only for authenticated users (up to 100 pts per subject)
  let pointsReward = { awarded: false, pointsAdded: 0, totalPoints: 0 };
  if (authedUser && scorePercentage > 0) {
    const subjRow = db
      .prepare('SELECT name, semester FROM subjects WHERE slug = ?')
      .get(subject_slug);
    pointsReward = awardBestScorePoints({
      userId: authedUser.id,
      sourceType: 'cbt_quiz',
      sourceKey: subject_slug,
      semester: subjRow?.semester || 1,
      subjectSlug: subject_slug,
      points: scorePercentage,
      label: `Kuis CBT ${subjRow?.name || subject_slug} (Skor ${scorePercentage}%)`
    });
  }

  res.json({
    sessionId,
    score: scorePercentage,
    isPassed,
    correctCount,
    totalQuestions: answers.length,
    earnedPoints,
    totalPoints,
    timeSpentSeconds: time_spent_seconds || 0,
    weakTopics,
    breakdown,
    leaderboardPointsAdded: pointsReward.pointsAdded,
    leaderboardTotalPoints: pointsReward.totalPoints
  });
});

router.get('/sql/schema', requireUser, (req, res) => {
  const sessionId = req.query.sessionId || 'default';
  const requestedDb = req.query.db || null;
  const metadata = getSchemaMetadata(sessionId, requestedDb, req.user.id);
  res.json(metadata);
});

router.get('/sql/questions', (req, res) => {
  res.json({
    questions: SQL_EXAM_QUESTIONS,
    total: SQL_EXAM_QUESTIONS.length
  });
});

router.post('/sql/execute', sqlLimiter, requireUser, (req, res) => {
  const { query, sessionId } = req.body;
  if (!query) {
    return res.status(400).json({ success: false, error: 'Query tidak boleh kosong.' });
  }

  const result = executeQuery(query, sessionId || 'default', req.user.id, { recordHistory: true });

  let pointsAwarded = 0;
  let totalPoints;
  if (result.success && result.viewCreated) {
    const reward = awardPointsOnce({
      userId: req.user.id,
      sourceType: 'sql_view',
      sourceKey: 'first_view_created',
      semester: 0,
      subjectSlug: 'basdat',
      points: 25,
      label: `Membuat VIEW SQL (${result.viewCreated})`
    });
    pointsAwarded = reward.pointsAdded;
    totalPoints = reward.totalPoints;
  }

  res.json({
    ...result,
    pointsAwarded,
    totalPoints
  });
});

router.post('/sql/check', sqlLimiter, requireUser, (req, res) => {
  const { query, questionId, sessionId, fromLiveSession } = req.body;
  const question = getExamQuestionById(questionId);
  if (!question) {
    return res.status(404).json({ passed: false, error: 'Soal latihan SQL tidak ditemukan.' });
  }
  const result = checkExamAnswer({
    query: query || '',
    question,
    sessionId: sessionId || 'default',
    userId: req.user.id,
    fromLiveSession: Boolean(fromLiveSession)
  });

  let pointsAwarded = 0;
  let totalPoints;
  if (result.passed) {
    const reward = awardPointsOnce({
      userId: req.user.id,
      sourceType: 'sql_exam',
      sourceKey: `q_${question.id}`,
      semester: 0,
      subjectSlug: 'basdat',
      points: question.points || 20,
      label: `SQL Soal #${question.id}: ${question.title}`
    });
    pointsAwarded = reward.pointsAdded;
    totalPoints = reward.totalPoints;
  }

  res.json({
    ...result,
    pointsAwarded,
    totalPoints
  });
});

router.post('/sql/terminal/clear', sqlLimiter, requireUser, (req, res) => {
  clearUserTerminalHistory(req.user.id);
  res.json({ success: true, message: 'Riwayat terminal berhasil dibersihkan.' });
});

router.post('/sql/draft', sqlLimiter, requireUser, (req, res) => {
  const { questionId, query } = req.body || {};
  const qNum = Number(questionId);
  if (Number.isNaN(qNum) || qNum < 1 || qNum > 30 || typeof query !== 'string') {
    return res.status(400).json({ error: 'questionId (1-30) dan query wajib disertakan.' });
  }
  const state = saveUserSqlProgress(req.user.id, {
    drafts: { [String(qNum)]: query }
  });
  res.json({ success: true, savedDraftCount: Object.keys(state.drafts).length });
});

router.post('/sql/reset', sqlLimiter, requireUser, (req, res) => {
  const { sessionId, keepActiveDb, onlyDb } = req.body || {};
  const result = resetSandbox(sessionId || 'default', {
    keepActiveDb: Boolean(keepActiveDb),
    userId: req.user.id,
    onlyDb: onlyDb || null
  });
  res.json(result);
});

router.get('/progress/me', requireUser, (req, res) => {
  const summary = getUserProgressSummary(req.user.id);
  const sqlWorkspace = getUserSqlWorkspaceState(req.user.id);
  res.json({
    user: req.user,
    ...summary,
    sqlWorkspace
  });
});

router.post('/progress/chapter', requireUser, (req, res) => {
  const { chapterId } = req.body || {};
  if (!chapterId) {
    return res.status(400).json({ error: 'chapterId wajib disertakan.' });
  }
  const chapter = db
    .prepare(
      `SELECT e.id, e.topic_title, e.subject_slug, COALESCE(s.semester, e.semester, 1) AS semester
       FROM explanations e
       LEFT JOIN subjects s ON e.subject_slug = s.slug
       WHERE e.id = ?`
    )
    .get(chapterId);

  if (!chapter) {
    return res.status(404).json({ error: 'Bab materi tidak ditemukan.' });
  }

  const reward = awardPointsOnce({
    userId: req.user.id,
    sourceType: 'chapter_read',
    sourceKey: chapter.id,
    semester: chapter.semester,
    subjectSlug: chapter.subject_slug,
    points: 25,
    label: `Selesai Bab: ${chapter.topic_title}`
  });

  res.json({
    success: true,
    chapterId: chapter.id,
    ...reward
  });
});

router.post('/progress/sql-module', requireUser, (req, res) => {
  const { moduleId, title } = req.body || {};
  if (!moduleId || !VALID_SQL_MODULE_IDS.has(String(moduleId))) {
    return res.status(400).json({ error: 'moduleId materi SQL tidak valid.' });
  }

  const reward = awardPointsOnce({
    userId: req.user.id,
    sourceType: 'sql_module',
    sourceKey: String(moduleId),
    semester: 0,
    subjectSlug: 'basdat',
    points: 15,
    label: `Modul Sintaks SQL: ${String(title || moduleId).slice(0, 80)}`
  });

  res.json({
    success: true,
    moduleId,
    ...reward
  });
});

router.get('/leaderboard', (req, res) => {
  const authedUser = getOptionalUser(req);
  const scope = String(req.query.scope || 'all');
  const limit = Number(req.query.limit) || 50;
  const data = getLeaderboard({
    scope,
    limit,
    currentUserId: authedUser?.id || null
  });
  res.json(data);
});

router.post('/php/execute', phpLimiter, (req, res) => {
  const authedUser = getOptionalUser(req);
  const { code, topicId, topicTitle } = req.body;
  if (!code || typeof code !== 'string') {
    return res.status(400).json({ success: false, error: 'Kode PHP tidak boleh kosong.' });
  }

  if (code.length > 12000) {
    return res.status(400).json({ success: false, error: 'Kode PHP melebihi batas maksimal 12.000 karakter.' });
  }

  // Reject shell execution backticks
  if (code.includes('`')) {
    return res.status(403).json({
      success: false,
      error: 'Peringatan Keamanan: Karakter backtick (eksekusi shell) dibatasi dalam sandbox.'
    });
  }

  // Security check: block dangerous system execution and file/network access functions
  const dangerousPatterns = /\b(shell_exec|exec|system|passthru|proc_open|popen|pcntl_exec|dl|eval|assert|include|require|include_once|require_once|file_put_contents|fwrite|fputs|unlink|rmdir|mkdir|rename|copy|chmod|chown|touch|symlink|link|curl_exec|curl_multi_exec|socket_create|socket_connect|fsockopen|pfsockopen|stream_socket_client|stream_socket_server|putenv|getenv|ini_set|mail|mb_send_mail|phpinfo|readfile|file_get_contents|fopen|highlight_file|opendir|readdir|closedir|php_uname|get_current_user|getmyuid|getmygid|getmypid|pcntl_\w+|posix_\w+)\b/i;
  if (dangerousPatterns.test(code)) {
    return res.status(403).json({
      success: false,
      error: 'Peringatan Keamanan: Fungsi akses sistem, file, atau jaringan dibatasi dalam lingkungan sandbox ini.'
    });
  }

  if (activePhpExecutions >= MAX_CONCURRENT_PHP_EXECUTIONS) {
    return res.status(429).json({
      success: false,
      error: 'Sandbox PHP sedang sibuk. Silakan coba lagi sebentar.'
    });
  }

  // Isolate every run in its own unpredictable directory so concurrent
  // executions cannot see each other's temporary scripts.
  let sandboxDir;
  try {
    sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studyhub-php-'));
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Gagal menyiapkan direktori sandbox.' });
  }
  const tmpFilePath = path.join(sandboxDir, 'script.php');

  try {
    fs.writeFileSync(tmpFilePath, code, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
  } catch (err) {
    fs.rmSync(sandboxDir, { recursive: true, force: true });
    return res.status(500).json({ success: false, error: 'Gagal membuat berkas sementara.' });
  }

  const startTime = Date.now();

  const disableFunctions = [
    'exec', 'passthru', 'shell_exec', 'system', 'proc_open', 'popen', 'pcntl_exec',
    'pcntl_fork', 'pcntl_signal', 'pcntl_alarm', 'pcntl_wait', 'pcntl_waitpid',
    'posix_kill', 'posix_mkfifo', 'posix_setuid', 'posix_setgid', 'posix_getuid',
    'posix_getgid', 'posix_getpid', 'posix_getppid', 'posix_uname',
    'curl_exec', 'curl_multi_exec', 'parse_ini_file', 'show_source', 'highlight_file',
    'file_get_contents', 'file_put_contents', 'fopen', 'fwrite', 'fread', 'unlink',
    'copy', 'rename', 'mkdir', 'rmdir', 'file', 'readfile', 'scandir', 'glob',
    'opendir', 'readdir', 'closedir', 'chown', 'chmod', 'touch', 'link', 'symlink',
    'putenv', 'getenv', 'phpinfo', 'php_uname', 'get_current_user', 'getmyuid',
    'getmygid', 'getmypid', 'dl', 'mail', 'mb_send_mail', 'socket_create',
    'socket_connect', 'fsockopen', 'pfsockopen', 'stream_socket_client',
    'stream_socket_server', 'assert'
  ].join(',');

  const disableClasses = [
    'SplFileObject', 'SplFileInfo', 'DirectoryIterator', 'RecursiveDirectoryIterator',
    'FilesystemIterator', 'PDO', 'Reflection', 'ReflectionClass', 'ReflectionFunction'
  ].join(',');

  const phpArgs = [
    '-d', 'display_errors=1',
    '-d', 'expose_php=0',
    '-d', 'max_execution_time=2',
    '-d', 'memory_limit=16M',
    '-d', 'allow_url_fopen=0',
    '-d', 'allow_url_include=0',
    '-d', `open_basedir=${sandboxDir}`,
    '-d', `disable_functions=${disableFunctions}`,
    '-d', `disable_classes=${disableClasses}`,
    tmpFilePath
  ];

  activePhpExecutions += 1;
  execFile(
    'php',
    phpArgs,
    {
      timeout: 3000,
      maxBuffer: 256 * 1024,
      cwd: sandboxDir,
      windowsHide: true,
      // Do not leak server secrets (JWT/admin keys) into the sandbox environment.
      env: { PATH: process.env.PATH || '/usr/bin:/bin', TMPDIR: sandboxDir }
    },
    (error, stdout, stderr) => {
      activePhpExecutions -= 1;
      const executionTimeMs = Date.now() - startTime;

      try {
        fs.rmSync(sandboxDir, { recursive: true, force: true });
      } catch (e) {
        // ignore cleanup error
      }

      if (error && error.killed) {
        return res.json({
          success: false,
          error: 'Eksekusi dibatalkan: Waktu eksekusi melebihi batas maksimal 2 detik (kemungkinan Infinite Loop).',
          executionTimeMs
        });
      }

      if (error && error.code === 'ENOENT') {
        return res.json({
          success: false,
          error: 'Runtime PHP tidak terpasang di server.',
          executionTimeMs
        });
      }

      const succeeded = !error || !stderr;
      let pointsAwarded = 0;
      let totalPoints;

      if (succeeded && authedUser) {
        const cleanTopic =
          typeof topicId === 'string' && /^[a-z0-9_-]{2,40}$/i.test(topicId.trim())
            ? topicId.trim().toLowerCase()
            : 'custom_php_run';
        const reward = awardPointsOnce({
          userId: authedUser.id,
          sourceType: 'php_topic',
          sourceKey: cleanTopic,
          semester: 0,
          subjectSlug: 'alpro',
          points: cleanTopic === 'custom_php_run' ? 15 : 20,
          label: `PHP Training: ${String(topicTitle || cleanTopic).slice(0, 60)}`
        });
        pointsAwarded = reward.pointsAdded;
        totalPoints = reward.totalPoints;
      }

      res.json({
        success: succeeded,
        output: stdout,
        error: stderr || (error ? error.message : null),
        executionTimeMs,
        pointsAwarded,
        totalPoints
      });
    }
  );
});

module.exports = router;
