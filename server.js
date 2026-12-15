// Just Us — tiny backend
// Stores everything in plain text (JSON) files on disk. No database.
// Files: data/messages.txt, data/presence.txt, data/seen.txt
// Typing status is kept in memory only (it's short-lived).

const express = require('express');
const cors = require('cors');
const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

//const DATA_DIR = path.join(__dirname, 'data'); // note this code need to uncomment if folder path is different.
const DATA_DIR = '/data';
const IMAGES_DIR = path.join(DATA_DIR, 'images');
const MSG_FILE = path.join(DATA_DIR, 'messages.txt');
const PRESENCE_FILE = path.join(DATA_DIR, 'presence.txt');
const SEEN_FILE = path.join(DATA_DIR, 'seen.txt');
const VALID_USERS = ['Tom', 'Jerry'];
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5MB

// ---- Daily password ----
// Change this each day and tell the other person. Case-insensitive.
// You can also set it without editing code: DAILY_PASSWORD=yourword node server.js
const DAILY_PASSWORD = process.env.DAILY_PASSWORD || 'pussy';

app.use('/images', express.static(IMAGES_DIR));

async function ensureFiles() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(IMAGES_DIR, { recursive: true });
  try { await fs.access(MSG_FILE); } catch { await fs.writeFile(MSG_FILE, '[]'); }
  try { await fs.access(PRESENCE_FILE); } catch { await fs.writeFile(PRESENCE_FILE, '{}'); }
  try { await fs.access(SEEN_FILE); } catch { await fs.writeFile(SEEN_FILE, '{}'); }
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, IMAGES_DIR),
    filename: (req, file, cb) => {
      const ext = (path.extname(file.originalname) || '').toLowerCase().slice(0, 8);
      cb(null, crypto.randomUUID() + ext);
    }
  }),
  limits: { fileSize: MAX_IMAGE_BYTES },
  fileFilter: (req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) return cb(new Error('Only image files are allowed'));
    cb(null, true);
  }
});

// Simple write queue so two requests can't corrupt a file by writing at the same time.
let queue = Promise.resolve();
function queued(fn) {
  const next = queue.then(fn, fn);
  queue = next.catch(() => {});
  return next;
}

async function readJsonFile(file, fallback) {
  try {
    const raw = await fs.readFile(file, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}
async function writeJsonFile(file, data) {
  // Write to a temp file, then rename it into place (atomic), so a concurrent
  // read can never see a half-written JSON file.
  const tmpFile = file + '.tmp-' + crypto.randomUUID();
  await fs.writeFile(tmpFile, JSON.stringify(data, null, 2));
  await fs.rename(tmpFile, file);
}

function isValidUser(u) { return VALID_USERS.includes(u); }

// ---- Messages ----

app.get('/api/messages', async (req, res) => {
  const all = await readJsonFile(MSG_FILE, []);
  res.json(all);
});

app.post('/api/messages', async (req, res) => {
  const { sender, text, image, replyTo } = req.body || {};
  const cleanText = typeof text === 'string' ? text.trim().slice(0, 1000) : '';
  const cleanImage = typeof image === 'string' ? path.basename(image) : null;
  if (!isValidUser(sender) || (!cleanText && !cleanImage)) {
    return res.status(400).json({ error: 'sender must be Tom or Jerry, and text or image is required' });
  }
  await queued(async () => {
    const all = await readJsonFile(MSG_FILE, []);

    // Store a small frozen snapshot of the message being replied to.
    let replySnapshot = null;
    if (typeof replyTo === 'string' && replyTo) {
      const original = all.find(m => m.id === replyTo);
      if (original) {
        replySnapshot = {
          id: original.id,
          sender: original.sender,
          text: (original.text || '').slice(0, 140),
          hasImage: !!original.image
        };
      }
    }

    all.push({
      id: Date.now() + '-' + Math.random().toString(36).slice(2, 8),
      sender,
      text: cleanText,
      image: cleanImage,
      ts: Date.now(),
      edited: false,
      editedAt: null,
      replyTo: replySnapshot,
      reactions: {},
      clearedBy: []
    });
    await writeJsonFile(MSG_FILE, all);
  });
  res.json({ ok: true });
});

// Edit a message's text. Only the original sender may edit their own message.
app.post('/api/messages/edit', async (req, res) => {
  const { id, sender, text } = req.body || {};
  const cleanText = typeof text === 'string' ? text.trim().slice(0, 1000) : '';
  if (!isValidUser(sender) || !id) {
    return res.status(400).json({ error: 'sender must be Tom or Jerry, and id is required' });
  }
  let result = { ok: false, error: 'Message not found' };
  await queued(async () => {
    const all = await readJsonFile(MSG_FILE, []);
    const msg = all.find(m => m.id === id);
    if (!msg) return;
    if (msg.sender !== sender) { result = { ok: false, error: 'You can only edit your own messages' }; return; }
    if (!cleanText && !msg.image) { result = { ok: false, error: 'Message text cannot be empty' }; return; }
    msg.text = cleanText;
    msg.edited = true;
    msg.editedAt = Date.now();
    await writeJsonFile(MSG_FILE, all);
    result = { ok: true };
  });
  if (!result.ok) return res.status(400).json(result);
  res.json(result);
});

// Delete (unsend) a message for everyone. Only the original sender may do this.
app.post('/api/messages/delete', async (req, res) => {
  const { id, sender } = req.body || {};
  if (!isValidUser(sender) || !id) {
    return res.status(400).json({ ok: false, error: 'sender must be Tom or Jerry, and id is required' });
  }
  let result = { ok: false, error: 'Message not found' };
  await queued(async () => {
    const all = await readJsonFile(MSG_FILE, []);
    const idx = all.findIndex(m => m.id === id);
    if (idx < 0) return;
    if (all[idx].sender !== sender) { result = { ok: false, error: 'You can only delete your own messages' }; return; }
    const [removed] = all.splice(idx, 1);
    await writeJsonFile(MSG_FILE, all);
    if (removed.image) {
      await fs.unlink(path.join(IMAGES_DIR, path.basename(removed.image))).catch(() => {});
    }
    result = { ok: true };
  });
  if (!result.ok) return res.status(400).json(result);
  res.json(result);
});

// Toggle a reaction. Calling it again with the same emoji removes it.
app.post('/api/messages/react', async (req, res) => {
  const { id, user, emoji } = req.body || {};
  if (!isValidUser(user) || !id || typeof emoji !== 'string' || !emoji || emoji.length > 16) {
    return res.status(400).json({ ok: false, error: 'user, id and a short emoji are required' });
  }
  let result = { ok: false, error: 'Message not found' };
  await queued(async () => {
    const all = await readJsonFile(MSG_FILE, []);
    const msg = all.find(m => m.id === id);
    if (!msg) return;
    if (!msg.reactions || typeof msg.reactions !== 'object') msg.reactions = {};
    const users = Array.isArray(msg.reactions[emoji]) ? msg.reactions[emoji] : [];
    const i = users.indexOf(user);
    if (i >= 0) users.splice(i, 1); else users.push(user);
    if (users.length) msg.reactions[emoji] = users; else delete msg.reactions[emoji];
    await writeJsonFile(MSG_FILE, all);
    result = { ok: true };
  });
  if (!result.ok) return res.status(400).json(result);
  res.json(result);
});

// Upload an image, get back a filename to attach to a message.
app.post('/api/upload', (req, res) => {
  upload.single('image')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: 'No image received' });
    res.json({ filename: req.file.filename });
  });
});

// Clear chat for one user. A message is deleted for good once BOTH users have cleared it.
app.post('/api/clear', async (req, res) => {
  const { user } = req.body || {};
  if (!isValidUser(user)) return res.status(400).json({ error: 'user must be Tom or Jerry' });
  await queued(async () => {
    const all = await readJsonFile(MSG_FILE, []);
    const toDelete = [];
    const updated = all
      .map(m => {
        const clearedBy = m.clearedBy || [];
        if (!clearedBy.includes(user)) clearedBy.push(user);
        return { ...m, clearedBy };
      })
      .filter(m => {
        const fullyCleared = (m.clearedBy || []).length >= 2;
        if (fullyCleared && m.image) toDelete.push(m.image);
        return !fullyCleared;
      });
    await writeJsonFile(MSG_FILE, updated);
    await Promise.all(toDelete.map(filename =>
      fs.unlink(path.join(IMAGES_DIR, path.basename(filename))).catch(() => {})
    ));
  });
  res.json({ ok: true });
});

// ---- Presence (online/offline) ----

app.post('/api/heartbeat', async (req, res) => {
  const { user } = req.body || {};
  if (!isValidUser(user)) return res.status(400).json({ error: 'user must be Tom or Jerry' });
  await queued(async () => {
    const presence = await readJsonFile(PRESENCE_FILE, {});
    presence[user] = Date.now();
    await writeJsonFile(PRESENCE_FILE, presence);
  });
  res.json({ ok: true });
});

app.get('/api/presence', async (req, res) => {
  const presence = await readJsonFile(PRESENCE_FILE, {});
  res.json(presence);
});

// ---- Typing indicator (in memory only) ----
// { "Tom": 1234567890, "Jerry": 1234567890 } — last time each user typed.

const typingAt = {};

app.post('/api/typing', (req, res) => {
  const { user } = req.body || {};
  if (!isValidUser(user)) return res.status(400).json({ error: 'user must be Tom or Jerry' });
  typingAt[user] = Date.now();
  res.json({ ok: true });
});

app.get('/api/typing', (req, res) => res.json(typingAt));

// ---- Seen / read receipts ----
// { "Tom": { "lastSeenId": "...", "seenAt": 1234567890 }, "Jerry": {...} }

app.post('/api/seen', async (req, res) => {
  const { user, lastSeenId } = req.body || {};
  if (!isValidUser(user) || !lastSeenId) {
    return res.status(400).json({ error: 'user must be Tom or Jerry, and lastSeenId is required' });
  }
  await queued(async () => {
    const seen = await readJsonFile(SEEN_FILE, {});
    seen[user] = { lastSeenId, seenAt: Date.now() };
    await writeJsonFile(SEEN_FILE, seen);
  });
  res.json({ ok: true });
});

app.get('/api/seen', async (req, res) => {
  const seen = await readJsonFile(SEEN_FILE, {});
  res.json(seen);
});

// ---- Password gate ----

app.post('/api/verify-password', (req, res) => {
  const { password } = req.body || {};
  const ok = typeof password === 'string' &&
    password.trim().toLowerCase() === DAILY_PASSWORD.trim().toLowerCase();
  res.json({ ok });
});

app.get('/api/health', (req, res) => res.json({ ok: true }));

const PORT = process.env.PORT || 3000;
ensureFiles().then(() => {
  app.listen(PORT, () => console.log('Just Us server running on port ' + PORT));
});
