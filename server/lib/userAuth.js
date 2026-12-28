const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const db = require('../db/database');

function resolveSecret(envName) {
  const value = process.env[envName]?.trim();
  if (value) return value;
  if (process.env.NODE_ENV === 'production') {
    throw new Error(`${envName} wajib diatur di lingkungan produksi.`);
  }
  // Development/test only: an ephemeral per-process secret, never a known fallback.
  return crypto.randomBytes(32).toString('hex');
}

const JWT_SECRET = resolveSecret('JWT_SECRET');
const ADMIN_SECRET = resolveSecret('ADMIN_SECRET_KEY');

/**
 * Extracts and verifies the logged-in user from Authorization: Bearer <token>.
 * Returns null if unauthenticated, expired, or invalid (never throws).
 */
function getOptionalUser(req) {
  const authHeader = req?.headers?.authorization;
  if (!authHeader || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  const token = authHeader.slice(7).trim();
  if (!token) return null;

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!decoded || !decoded.id) return null;
    const user = db
      .prepare('SELECT id, nim_or_email, name, role FROM users WHERE id = ?')
      .get(decoded.id);
    return user || null;
  } catch {
    return null;
  }
}

function requireUser(req, res, next) {
  const user = getOptionalUser(req);
  if (!user) {
    return res.status(401).json({ error: 'Silakan masuk akun terlebih dahulu untuk menyimpan progres dan poin.' });
  }
  req.user = user;
  next();
}

module.exports = {
  JWT_SECRET,
  ADMIN_SECRET,
  resolveSecret,
  getOptionalUser,
  requireUser
};
