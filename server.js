
const express = require("express");
const Database = require("better-sqlite3");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const UPLOAD_DIR = path.join(DATA_DIR, "uploads");
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const ADMIN_SECRET = process.env.ADMIN_SECRET;

if (!ADMIN_PASSWORD || !ADMIN_SECRET) {
  console.error("Missing ADMIN_PASSWORD or ADMIN_SECRET");
  process.exit(1);
}

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, "drex.db"));
db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS media (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category TEXT NOT NULL,
    title TEXT DEFAULT '',
    image TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    url TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS idea_submissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    idea TEXT NOT NULL,
    details TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS channel_submissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_name TEXT NOT NULL,
    channel_url TEXT NOT NULL,
    platform TEXT NOT NULL,
    platform_name TEXT DEFAULT '',
    description TEXT DEFAULT '',
    contact TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
`);

// ترقية قواعد البيانات القديمة لإضافة اسم المنصة المخصص.
const submissionColumns = db.prepare("PRAGMA table_info(channel_submissions)").all().map(column => column.name);
if (!submissionColumns.includes("platform_name")) db.exec("ALTER TABLE channel_submissions ADD COLUMN platform_name TEXT DEFAULT ''");

// استبدال روابط الحسابات القديمة بروابط DREX الرسمية مرة واحدة فقط
const accountsSeedKey = "drex_official_accounts_seed_v1";
const accountsSeeded = db.prepare("SELECT value FROM settings WHERE key = ?").get(accountsSeedKey);
if (!accountsSeeded) {
  const officialAccounts = [
    ["X / تويتر", "https://x.com/DREX_7A"],
    ["KICK", "https://kick.com/drex-7a"],
    ["TikTok", "https://www.tiktok.com/@drex_7a"],
    ["WhatsApp", "https://whatsapp.com/channel/0029VbCT4047Noa6hyVshu3R"],
    ["Discord", "https://discord.gg/AdJePcXNc"]
  ];
  const seedAccounts = db.transaction(() => {
    db.prepare("DELETE FROM accounts").run();
    const add = db.prepare("INSERT INTO accounts (name, url) VALUES (?, ?)");
    for (const account of officialAccounts) add.run(...account);
    db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(accountsSeedKey, "done");
  });
  seedAccounts();
}

app.use(express.json({ limit: "12mb" }));
app.use(express.static(__dirname));

app.use("/uploads", express.static(UPLOAD_DIR));

function sign(value) {
  return crypto
    .createHmac("sha256", ADMIN_SECRET)
    .update(value)
    .digest("hex");
}

function safeEqual(a, b) {
  const first = Buffer.from(String(a));
  const second = Buffer.from(String(b));

  return first.length === second.length &&
    crypto.timingSafeEqual(first, second);
}

function createToken() {
  const expires = Date.now() + 12 * 60 * 60 * 1000;
  return expires + "." + sign(String(expires));
}

function getCookie(req, name) {
  const cookies = (req.headers.cookie || "").split(";");

  for (const item of cookies) {
    const parts = item.trim().split("=");
    if (parts[0] === name) return parts.slice(1).join("=");
  }

  return "";
}

function requireAdmin(req, res, next) {
  const token = getCookie(req, "drex_admin");
  const parts = token.split(".");
  const expires = Number(parts[0]);
  const signature = parts[1] || "";

  if (
    !expires ||
    expires < Date.now() ||
    !safeEqual(signature, sign(String(expires)))
  ) {
    return res.status(401).json({ error: "غير مصرح" });
  }

  next();
}

const loginAttempts = new Map();

app.post("/api/login", (req, res) => {
  const ip = req.ip;
  const attempts = loginAttempts.get(ip) || {
    count: 0,
    until: 0
  };

  if (attempts.until > Date.now() && attempts.count >= 5) {
    return res.status(429).json({
      error: "محاولات كثيرة، حاول لاحقاً"
    });
  }

  if (!safeEqual(req.body.password || "", ADMIN_PASSWORD)) {
    attempts.count++;

    if (attempts.count >= 5) {
      attempts.until = Date.now() + 10 * 60 * 1000;
    }

    loginAttempts.set(ip, attempts);

    return res.status(401).json({
      error: "كلمة المرور غير صحيحة"
    });
  }

  loginAttempts.delete(ip);

  const token = createToken();
  res.setHeader("Set-Cookie", "drex_admin=" + token + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200" + (process.env.NODE_ENV === "production" ? "; Secure" : ""));

  res.json({ success: true });
});

app.post("/api/logout", (req, res) => {
  res.setHeader("Set-Cookie", "drex_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0" + (process.env.NODE_ENV === "production" ? "; Secure" : ""));
  res.json({ success: true });
});

app.get("/api/settings", (req, res) => {
  const rows = db.prepare(
    "SELECT key, value FROM settings"
  ).all();

  const settings = {};

  for (const row of rows) {
    try {
      settings[row.key] = JSON.parse(row.value);
    } catch {
      settings[row.key] = row.value;
    }
  }

  res.json(settings);
});

app.put("/api/settings", requireAdmin, (req, res) => {
  const save = db.prepare(`
    INSERT INTO settings (key, value)
    VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);

  const transaction = db.transaction((settings) => {
    for (const [key, value] of Object.entries(settings)) {
      if (!/^[a-zA-Z0-9_-]{1,60}$/.test(key)) continue;
      save.run(key, JSON.stringify(value));
    }
  });

  transaction(req.body || {});
  res.json({ success: true });
});

app.get("/api/media", (req, res) => {
  const rows = db.prepare(
    "SELECT * FROM media ORDER BY id DESC"
  ).all();

  res.json(rows);
});

app.post("/api/media", requireAdmin, (req, res) => {
  const { category, title, image } = req.body || {};
  const allowed = ["respect", "mt", "power", "falcons"];

  if (!allowed.includes(category)) {
    return res.status(400).json({ error: "القسم غير صحيح" });
  }

  if (typeof image !== "string" || image.length > 10 * 1024 * 1024) {
    return res.status(400).json({ error: "الصورة غير صالحة أو كبيرة" });
  }

  const match = image.match(
    /^data:image\/(jpeg|png|webp|gif);base64,([A-Za-z0-9+/=]+)$/
  );

  if (!match) {
    return res.status(400).json({ error: "صيغة الصورة غير مدعومة" });
  }

  const extension = match[1] === "jpeg" ? "jpg" : match[1];
  const filename = crypto.randomUUID() + "." + extension;
  const filepath = path.join(UPLOAD_DIR, filename);
  const buffer = Buffer.from(match[2], "base64");

  if (buffer.length > 7 * 1024 * 1024) {
    return res.status(400).json({ error: "حجم الصورة أكبر من المسموح" });
  }

  fs.writeFileSync(filepath, buffer);

  const imageUrl = "/uploads/" + filename;

  const result = db.prepare(`
    INSERT INTO media (category, title, image)
    VALUES (?, ?, ?)
  `).run(category, String(title || "").slice(0, 150), imageUrl);

  res.json({
    success: true,
    id: result.lastInsertRowid,
    image: imageUrl
  });
});

app.delete("/api/media/:id", requireAdmin, (req, res) => {
  const item = db.prepare(
    "SELECT * FROM media WHERE id = ?"
  ).get(req.params.id);

  if (!item) {
    return res.status(404).json({ error: "اللقطة غير موجودة" });
  }

  db.prepare("DELETE FROM media WHERE id = ?").run(req.params.id);

  const filename = path.basename(item.image);
  const filepath = path.join(UPLOAD_DIR, filename);

  if (fs.existsSync(filepath)) fs.unlinkSync(filepath);

  res.json({ success: true });
});

app.get("/api/accounts", (req, res) => {
  res.json(
    db.prepare("SELECT * FROM accounts ORDER BY id").all()
  );
});

app.post("/api/accounts", requireAdmin, (req, res) => {
  const name = String(req.body.name || "").trim();
  const url = String(req.body.url || "").trim();

  if (!name || !url || name.length > 100) {
    return res.status(400).json({ error: "البيانات غير مكتملة" });
  }

  try {
    const parsed = new URL(url);
    if (!["https:", "http:"].includes(parsed.protocol)) {
      throw new Error("Invalid protocol");
    }
  } catch {
    return res.status(400).json({ error: "الرابط غير صحيح" });
  }

  const result = db.prepare(
    "INSERT INTO accounts (name, url) VALUES (?, ?)"
  ).run(name, url);

  res.json({ success: true, id: result.lastInsertRowid });
});

app.delete("/api/accounts/:id", requireAdmin, (req, res) => {
  const result = db.prepare(
    "DELETE FROM accounts WHERE id = ?"
  ).run(req.params.id);

  res.json({ success: result.changes > 0 });
});


// تعديل لقطة موجودة
app.put("/api/media/:id", requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const { category, title } = req.body || {};
  const allowed = ["respect", "mt", "power", "falcons"];
  if (!Number.isInteger(id) || id < 1) {
    return res.status(400).json({ error: "رقم اللقطة غير صحيح" });
  }
  if (category !== undefined && !allowed.includes(category)) {
    return res.status(400).json({ error: "القسم غير صحيح" });
  }
  const current = db.prepare("SELECT * FROM media WHERE id = ?").get(id);
  if (!current) return res.status(404).json({ error: "اللقطة غير موجودة" });
  db.prepare("UPDATE media SET category = ?, title = ? WHERE id = ?")
    .run(category || current.category,
      title === undefined ? current.title : String(title).slice(0, 150), id);
  res.json({ success: true });
});

// تعديل حساب موجود
app.put("/api/accounts/:id", requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const current = db.prepare("SELECT * FROM accounts WHERE id = ?").get(id);
  if (!current) return res.status(404).json({ error: "الحساب غير موجود" });
  const name = req.body.name === undefined ? current.name : String(req.body.name).trim();
  const url = req.body.url === undefined ? current.url : String(req.body.url).trim();
  if (!name || name.length > 100 || !url) {
    return res.status(400).json({ error: "البيانات غير مكتملة" });
  }
  try {
    const parsed = new URL(url);
    if (!["https:", "http:"].includes(parsed.protocol)) throw new Error("Invalid protocol");
  } catch {
    return res.status(400).json({ error: "الرابط غير صحيح" });
  }
  db.prepare("UPDATE accounts SET name = ?, url = ? WHERE id = ?").run(name, url, id);
  res.json({ success: true });
});


function validHttpUrl(value) {
  try {
    const parsed = new URL(value);
    return ["https:", "http:"].includes(parsed.protocol);
  } catch { return false; }
}

// Public channel submission: every request starts pending review.
app.post("/api/channel-submissions", (req, res) => {
  const channelName = String(req.body.channelName || "").trim();
  const channelUrl = String(req.body.channelUrl || "").trim();
  const platform = String(req.body.platform || "").trim();
  const platformName = String(req.body.platformName || "").trim();
  const description = String(req.body.description || "").trim();
  const contact = String(req.body.contact || "").trim();
  if (channelName.length < 2 || channelName.length > 80 ||
      !validHttpUrl(channelUrl) ||
      !["kick", "youtube", "twitch", "other"].includes(platform) ||
      (platform === "other" && (platformName.length < 2 || platformName.length > 60)) ||
      platformName.length > 60 || description.length > 500 || contact.length > 120) {
    return res.status(400).json({ error: "تحقق من البيانات المدخلة وحاول مجدداً" });
  }
  const result = db.prepare(`
    INSERT INTO channel_submissions
      (channel_name, channel_url, platform, platform_name, description, contact)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(channelName, channelUrl, platform, platform === "other" ? platformName : "", description, contact);
  res.status(201).json({ success: true, id: result.lastInsertRowid, message: "وصل طلبك للإدارة وهو قيد المراجعة." });
});

// Only accepted channels are visible publicly.
app.get("/api/approved-channels", (req, res) => {
  const rows = db.prepare(`
    SELECT id, channel_name AS name, channel_url AS url, platform, platform_name, description
    FROM channel_submissions WHERE status = 'approved'
    ORDER BY id DESC
  `).all();
  res.json(rows);
});

// Review queue is private to admins.
app.get("/api/channel-submissions", requireAdmin, (req, res) => {
  res.json(db.prepare("SELECT * FROM channel_submissions ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, id DESC").all());
});

app.put("/api/channel-submissions/:id", requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const status = String(req.body.status || "");
  if (!Number.isInteger(id) || id < 1 || !["approved", "rejected", "pending"].includes(status)) {
    return res.status(400).json({ error: "بيانات المراجعة غير صحيحة" });
  }
  const result = db.prepare("UPDATE channel_submissions SET status = ? WHERE id = ?").run(status, id);
  if (!result.changes) return res.status(404).json({ error: "الطلب غير موجود" });
  res.json({ success: true });
});

app.delete("/api/channel-submissions/:id", requireAdmin, (req, res) => {
  const result = db.prepare("DELETE FROM channel_submissions WHERE id = ?").run(req.params.id);
  res.json({ success: result.changes > 0 });
});

// DREX IDEAS: public suggestions are private until approved by an admin.
app.post("/api/ideas", (req, res) => {
  const name = String(req.body.name || "").trim();
  const idea = String(req.body.idea || "").trim();
  const details = String(req.body.details || "").trim();
  if (name.length < 2 || name.length > 60 || idea.length < 4 || idea.length > 120 || details.length > 1000) {
    return res.status(400).json({ error: "تحقق من الاسم والفكرة والتفاصيل." });
  }
  const result = db.prepare("INSERT INTO idea_submissions (name, idea, details) VALUES (?, ?, ?)").run(name, idea, details);
  res.status(201).json({ success: true, id: result.lastInsertRowid, message: "وصل اقتراحك للإدارة وهو قيد المراجعة." });
});

app.get("/api/approved-ideas", (req, res) => {
  const rows = db.prepare("SELECT id, name, idea, details, created_at FROM idea_submissions WHERE status = 'approved' ORDER BY id DESC LIMIT 30").all();
  res.json(rows);
});

app.get("/api/ideas", requireAdmin, (req, res) => {
  res.json(db.prepare("SELECT * FROM idea_submissions ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, id DESC").all());
});

app.put("/api/ideas/:id", requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const status = String(req.body.status || "");
  if (!Number.isInteger(id) || id < 1 || !["approved", "rejected", "pending"].includes(status)) {
    return res.status(400).json({ error: "بيانات مراجعة الاقتراح غير صحيحة." });
  }
  const result = db.prepare("UPDATE idea_submissions SET status = ? WHERE id = ?").run(status, id);
  if (!result.changes) return res.status(404).json({ error: "الاقتراح غير موجود." });
  res.json({ success: true });
});

app.delete("/api/ideas/:id", requireAdmin, (req, res) => {
  const result = db.prepare("DELETE FROM idea_submissions WHERE id = ?").run(req.params.id);
  res.json({ success: result.changes > 0 });
});

app.get("/api/health", (req, res) => {
  res.json({ status: "ok", site: "DREX WEBSITE" });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("DREX WEBSITE running on port " + PORT);
});
