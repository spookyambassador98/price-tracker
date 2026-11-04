import { createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { Router } from "express";
import * as Y from "yjs";
import { prisma } from "../db.js";
import { asyncHandler } from "../lib/asyncHandler.js";

const scrypt = promisify(scryptCb) as (password: string, salt: string, keylen: number) => Promise<Buffer>;
const PALETTE = ["#F45D5D", "#F2994A", "#F2C94C", "#6FCF97", "#2FD4C6", "#56CCF2", "#5B8DEF", "#9B51E0", "#EB5FA8", "#B7791F"];

type UserRow = { id: string; email: string; name: string; color: string; password_hash?: string };
type DocRow = {
  id: string;
  title: string;
  icon: string;
  owner_id: string;
  owner_name?: string;
  encrypted: boolean;
  forked_from_document_id: string | null;
  state_b64?: string;
  created_at: Date;
  updated_at: Date;
};

let schemaReady: Promise<void> | null = null;

function secret(): string {
  const value = process.env.JWT_SECRET || process.env.CRON_SECRET;
  if (!value) throw new Error("JWT_SECRET is not set");
  return value;
}

function pickColor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash << 5) - hash + seed.charCodeAt(i);
  return PALETTE[Math.abs(hash | 0) % PALETTE.length]!;
}

async function hashPassword(plain: string): Promise<string> {
  const salt = randomBytes(16).toString("base64url");
  const derived = await scrypt(plain, salt, 32);
  return `scrypt$${salt}$${Buffer.from(derived).toString("base64url")}`;
}

async function verifyPassword(plain: string, stored: string): Promise<boolean> {
  const [scheme, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const derived = Buffer.from(await scrypt(plain, salt, 32));
  const expected = Buffer.from(hash, "base64url");
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}

function signToken(user: { id: string; email: string; name: string; color: string }): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({
    sub: user.id,
    email: user.email,
    name: user.name,
    color: user.color,
    exp: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60,
  })).toString("base64url");
  const data = `${header}.${body}`;
  const sig = createHmac("sha256", secret()).update(data).digest("base64url");
  return `${data}.${sig}`;
}

function readToken(header: string | undefined): { id: string; email: string; name: string; color: string } | null {
  const token = String(header || "").replace(/^Bearer\s+/i, "");
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [h, body, sig] = parts;
  if (!h || !body || !sig) return null;
  const expected = createHmac("sha256", secret()).update(`${h}.${body}`).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { sub: string; email: string; name: string; color: string; exp: number };
  if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
  return { id: payload.sub, email: payload.email, name: payload.name, color: payload.color };
}

async function ensureSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      await prisma.$executeRawUnsafe("CREATE SCHEMA IF NOT EXISTS middocs");
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS middocs.users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        name TEXT NOT NULL,
        color TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS middocs.documents (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        title TEXT NOT NULL DEFAULT 'Untitled document',
        icon TEXT NOT NULL DEFAULT '📄',
        owner_id UUID NOT NULL REFERENCES middocs.users(id) ON DELETE CASCADE,
        encrypted BOOLEAN NOT NULL DEFAULT false,
        forked_from_document_id UUID,
        state_b64 TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS middocs.document_access (
        user_id UUID NOT NULL REFERENCES middocs.users(id) ON DELETE CASCADE,
        document_id UUID NOT NULL REFERENCES middocs.documents(id) ON DELETE CASCADE,
        last_opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, document_id)
      )`);
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS middocs.pending_updates (
        id BIGSERIAL PRIMARY KEY,
        document_id UUID NOT NULL REFERENCES middocs.documents(id) ON DELETE CASCADE,
        update_b64 TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS middocs.awareness (
        document_id UUID NOT NULL REFERENCES middocs.documents(id) ON DELETE CASCADE,
        client_id TEXT NOT NULL,
        update_b64 TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (document_id, client_id)
      )`);
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS middocs.signals (
        id BIGSERIAL PRIMARY KEY,
        document_id UUID NOT NULL REFERENCES middocs.documents(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
    })().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  await schemaReady;
}

function emptyState(): string {
  const doc = new Y.Doc();
  doc.getText("quill");
  const update = Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
  doc.destroy();
  return update;
}

function mergeState(stateB64: string, updateB64: string): string {
  const doc = new Y.Doc();
  if (stateB64) Y.applyUpdate(doc, Buffer.from(stateB64, "base64"));
  Y.applyUpdate(doc, Buffer.from(updateB64, "base64"));
  const next = Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
  doc.destroy();
  return next;
}

function iso(value: Date | string): string {
  return new Date(value).toISOString();
}

function mapDocument(row: DocRow, viewerId: string) {
  return {
    id: row.id,
    title: row.title,
    icon: row.icon,
    ownerId: row.owner_id,
    ownerName: row.owner_name ?? "",
    isOwner: row.owner_id === viewerId,
    updatedAt: iso(row.updated_at),
    createdAt: iso(row.created_at),
    encrypted: Boolean(row.encrypted),
    forkedFromDocumentId: row.forked_from_document_id,
  };
}

function publicUser(user: { id: string; email: string; name: string; color: string }) {
  return { id: user.id, email: user.email, name: user.name, color: user.color };
}

export const middocsRouter = Router();

middocsRouter.use(asyncHandler(async (req, _res, next) => {
  if (req.path.startsWith("/auth") || req.path.startsWith("/documents") || req.path.startsWith("/sync")) {
    await ensureSchema();
  }
  next();
}));

middocsRouter.post("/auth/register", asyncHandler(async (req, res) => {
  const email = String(req.body?.email || "").toLowerCase().trim();
  const password = String(req.body?.password || "");
  const name = String(req.body?.name || "").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    res.status(400).json({ error: "Enter a valid email" });
    return;
  }
  if (password.length < 6) {
    res.status(400).json({ error: "Password must be at least 6 characters" });
    return;
  }
  if (!name || name.length > 80) {
    res.status(400).json({ error: "Name is required" });
    return;
  }
  const existing = await prisma.$queryRaw<UserRow[]>`SELECT id FROM middocs.users WHERE email = ${email} LIMIT 1`;
  if (existing.length) {
    res.status(409).json({ error: "An account with this email already exists" });
    return;
  }
  const passwordHash = await hashPassword(password);
  const color = pickColor(email);
  const rows = await prisma.$queryRaw<UserRow[]>`
    INSERT INTO middocs.users (email, password_hash, name, color)
    VALUES (${email}, ${passwordHash}, ${name}, ${color})
    RETURNING id, email, name, color`;
  const user = publicUser(rows[0]!);
  res.status(201).json({ token: signToken(user), user });
}));

middocsRouter.post("/auth/login", asyncHandler(async (req, res) => {
  const email = String(req.body?.email || "").toLowerCase().trim();
  const password = String(req.body?.password || "");
  if (!email || !password) {
    res.status(400).json({ error: "Email and password are required" });
    return;
  }
  const rows = await prisma.$queryRaw<UserRow[]>`
    SELECT id, email, name, color, password_hash FROM middocs.users WHERE email = ${email} LIMIT 1`;
  const row = rows[0];
  if (!row?.password_hash || !(await verifyPassword(password, row.password_hash))) {
    res.status(401).json({ error: "Invalid email or password" });
    return;
  }
  const user = publicUser(row);
  res.json({ token: signToken(user), user });
}));

middocsRouter.get("/auth/me", asyncHandler(async (req, res) => {
  const user = readToken(req.headers.authorization);
  if (!user) {
    res.status(401).json({ error: "Sign in required" });
    return;
  }
  res.json({ user: publicUser(user) });
}));

function requireUser(req: { headers: { authorization?: string } }, res: { status: (code: number) => { json: (body: unknown) => void } }) {
  const user = readToken(req.headers.authorization);
  if (!user) {
    res.status(401).json({ error: "Sign in required" });
    return null;
  }
  return user;
}

middocsRouter.get("/documents", asyncHandler(async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const rows = await prisma.$queryRaw<DocRow[]>`
    SELECT d.id, d.title, d.icon, d.owner_id, d.created_at, d.updated_at, d.encrypted,
           d.forked_from_document_id, u.name AS owner_name
    FROM middocs.document_access da
    JOIN middocs.documents d ON d.id = da.document_id
    JOIN middocs.users u ON u.id = d.owner_id
    WHERE da.user_id = ${user.id}::uuid
    ORDER BY d.updated_at DESC`;
  res.json({ documents: rows.map((row) => mapDocument(row, user.id)) });
}));

middocsRouter.post("/documents", asyncHandler(async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const title = String(req.body?.title || "Untitled document").trim().slice(0, 200) || "Untitled document";
  const icon = String(req.body?.icon || "📄").trim().slice(0, 8) || "📄";
  const encrypted = Boolean(req.body?.encrypted);
  const initial = typeof req.body?.initialState === "string" ? req.body.initialState : "";
  if (encrypted && !initial) {
    res.status(400).json({ error: "initialState is required when creating an encrypted document" });
    return;
  }
  const state = encrypted ? initial : emptyState();
  const rows = await prisma.$queryRaw<DocRow[]>`
    INSERT INTO middocs.documents (title, icon, owner_id, encrypted, state_b64)
    VALUES (${title}, ${icon}, ${user.id}::uuid, ${encrypted}, ${state})
    RETURNING id, title, icon, owner_id, created_at, updated_at, encrypted, forked_from_document_id`;
  const doc = rows[0]!;
  await prisma.$executeRaw`
    INSERT INTO middocs.document_access (user_id, document_id)
    VALUES (${user.id}::uuid, ${doc.id}::uuid)
    ON CONFLICT (user_id, document_id) DO UPDATE SET last_opened_at = now()`;
  res.status(201).json({ document: mapDocument({ ...doc, owner_name: user.name }, user.id) });
}));

middocsRouter.get("/documents/:id", asyncHandler(async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const rows = await prisma.$queryRaw<DocRow[]>`
    SELECT d.id, d.title, d.icon, d.owner_id, d.created_at, d.updated_at, d.encrypted,
           d.forked_from_document_id, u.name AS owner_name
    FROM middocs.documents d
    JOIN middocs.users u ON u.id = d.owner_id
    WHERE d.id = ${req.params.id}::uuid
    LIMIT 1`;
  const row = rows[0];
  if (!row) {
    res.status(404).json({ error: "Document not found" });
    return;
  }
  await prisma.$executeRaw`
    INSERT INTO middocs.document_access (user_id, document_id)
    VALUES (${user.id}::uuid, ${row.id}::uuid)
    ON CONFLICT (user_id, document_id) DO UPDATE SET last_opened_at = now()`;
  res.json({ document: mapDocument(row, user.id) });
}));

middocsRouter.patch("/documents/:id", asyncHandler(async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const title = typeof req.body?.title === "string" ? req.body.title.trim().slice(0, 200) : "";
  const icon = typeof req.body?.icon === "string" ? req.body.icon.trim().slice(0, 8) : "";
  if (!title && !icon) {
    res.status(400).json({ error: "Provide a title and/or an icon to update" });
    return;
  }
  if (title) {
    await prisma.$executeRaw`UPDATE middocs.documents SET title = ${title}, updated_at = now() WHERE id = ${req.params.id}::uuid`;
  }
  if (icon) {
    await prisma.$executeRaw`UPDATE middocs.documents SET icon = ${icon}, updated_at = now() WHERE id = ${req.params.id}::uuid`;
  }
  res.json({ ok: true });
}));

middocsRouter.delete("/documents/:id", asyncHandler(async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const rows = await prisma.$queryRaw<{ owner_id: string }[]>`SELECT owner_id FROM middocs.documents WHERE id = ${req.params.id}::uuid LIMIT 1`;
  if (!rows[0]) {
    res.status(404).json({ error: "Document not found" });
    return;
  }
  if (rows[0].owner_id !== user.id) {
    res.status(403).json({ error: "Only the owner can delete this document" });
    return;
  }
  await prisma.$executeRaw`DELETE FROM middocs.documents WHERE id = ${req.params.id}::uuid`;
  res.json({ ok: true });
}));

middocsRouter.get("/documents/:id/state", asyncHandler(async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const rows = await prisma.$queryRaw<{ encrypted: boolean; state_b64: string }[]>`
    SELECT encrypted, state_b64 FROM middocs.documents WHERE id = ${req.params.id}::uuid LIMIT 1`;
  if (!rows[0]) {
    res.status(404).json({ error: "Document not found" });
    return;
  }
  const pending = rows[0].encrypted
    ? await prisma.$queryRaw<{ update_b64: string }[]>`SELECT update_b64 FROM middocs.pending_updates WHERE document_id = ${req.params.id}::uuid ORDER BY id ASC`
    : [];
  res.json({ encrypted: rows[0].encrypted, baseline: rows[0].state_b64 || null, pending: pending.map((row) => row.update_b64) });
}));

middocsRouter.get("/documents/:id/branches", asyncHandler(async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const rows = await prisma.$queryRaw<{ id: string; title: string; icon: string; created_at: Date }[]>`
    SELECT id, title, icon, created_at FROM middocs.documents
    WHERE forked_from_document_id = ${req.params.id}::uuid
    ORDER BY created_at DESC`;
  res.json({ branches: rows.map((row) => ({ id: row.id, title: row.title, icon: row.icon, createdAt: iso(row.created_at) })) });
}));

middocsRouter.post("/documents/:id/branch", asyncHandler(async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const parent = await prisma.$queryRaw<DocRow[]>`
    SELECT id, title, icon, encrypted, state_b64 FROM middocs.documents WHERE id = ${req.params.id}::uuid LIMIT 1`;
  if (!parent[0]) {
    res.status(404).json({ error: "Document not found" });
    return;
  }
  const title = `${parent[0].title} branch`.slice(0, 200);
  const rows = await prisma.$queryRaw<DocRow[]>`
    INSERT INTO middocs.documents (title, icon, owner_id, encrypted, state_b64, forked_from_document_id)
    VALUES (${title}, ${parent[0].icon}, ${user.id}::uuid, ${parent[0].encrypted}, ${parent[0].state_b64 ?? ""}, ${parent[0].id}::uuid)
    RETURNING id, title, icon, owner_id, created_at, updated_at, encrypted, forked_from_document_id`;
  await prisma.$executeRaw`INSERT INTO middocs.document_access (user_id, document_id) VALUES (${user.id}::uuid, ${rows[0]!.id}::uuid)`;
  res.status(201).json({ document: mapDocument({ ...rows[0]!, owner_name: user.name }, user.id) });
}));

middocsRouter.get("/documents/:id/history", asyncHandler(async (req, res) => {
  if (!requireUser(req, res)) return;
  res.json({ snapshots: [] });
}));

middocsRouter.get("/documents/:id/timelapse", asyncHandler(async (req, res) => {
  if (!requireUser(req, res)) return;
  res.json({ ops: [] });
}));

middocsRouter.get("/documents/:id/timelapse/updates", asyncHandler(async (req, res) => {
  if (!requireUser(req, res)) return;
  res.json({ updates: [] });
}));

middocsRouter.get("/sync/:id", asyncHandler(async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const rows = await prisma.$queryRaw<DocRow[]>`
    SELECT id, title, owner_id, encrypted, state_b64 FROM middocs.documents WHERE id = ${req.params.id}::uuid LIMIT 1`;
  const doc = rows[0];
  if (!doc) {
    res.status(404).json({ error: "Document not found" });
    return;
  }
  const pending = doc.encrypted
    ? await prisma.$queryRaw<{ update_b64: string }[]>`SELECT update_b64 FROM middocs.pending_updates WHERE document_id = ${doc.id}::uuid ORDER BY id ASC`
    : [];
  const awareness = await prisma.$queryRaw<{ client_id: string; update_b64: string }[]>`
    SELECT client_id, update_b64 FROM middocs.awareness
    WHERE document_id = ${doc.id}::uuid AND updated_at > now() - interval '30 seconds'`;
  const since = Number(req.query.since || 0);
  const signals = await prisma.$queryRaw<{ id: number; kind: string; payload: string }[]>`
    SELECT id, kind, payload FROM middocs.signals
    WHERE document_id = ${doc.id}::uuid AND id > ${since}
    ORDER BY id ASC LIMIT 40`;
  res.json({
    title: doc.title,
    ownerId: doc.owner_id,
    encrypted: doc.encrypted,
    state: doc.state_b64 ?? "",
    pending: pending.map((row) => row.update_b64),
    awareness: awareness.map((row) => ({ clientId: row.client_id, update: row.update_b64 })),
    signals: signals.map((row) => ({ id: Number(row.id), kind: row.kind, ...JSON.parse(row.payload) })),
  });
}));

middocsRouter.post("/sync/:id", asyncHandler(async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;
  const rows = await prisma.$queryRaw<DocRow[]>`
    SELECT id, encrypted, state_b64 FROM middocs.documents WHERE id = ${req.params.id}::uuid LIMIT 1`;
  const doc = rows[0];
  if (!doc) {
    res.status(404).json({ error: "Document not found" });
    return;
  }
  const body = req.body ?? {};

  if (body.type === "update" && typeof body.update === "string") {
    if (doc.encrypted) {
      await prisma.$executeRaw`INSERT INTO middocs.pending_updates (document_id, update_b64) VALUES (${doc.id}::uuid, ${body.update})`;
    } else {
      for (let attempt = 0; attempt < 4; attempt++) {
        const current = await prisma.$queryRaw<{ state_b64: string }[]>`SELECT state_b64 FROM middocs.documents WHERE id = ${doc.id}::uuid`;
        const prev = current[0]?.state_b64 ?? "";
        const next = mergeState(prev, body.update);
        const saved = await prisma.$queryRaw<{ id: string }[]>`
          UPDATE middocs.documents SET state_b64 = ${next}, updated_at = now()
          WHERE id = ${doc.id}::uuid AND state_b64 = ${prev}
          RETURNING id`;
        if (saved.length) break;
      }
    }
    res.json({ ok: true });
    return;
  }

  if (body.type === "checkpoint" && typeof body.state === "string") {
    await prisma.$executeRaw`UPDATE middocs.documents SET state_b64 = ${body.state}, updated_at = now() WHERE id = ${doc.id}::uuid`;
    await prisma.$executeRaw`DELETE FROM middocs.pending_updates WHERE document_id = ${doc.id}::uuid`;
    res.json({ ok: true });
    return;
  }

  if (body.type === "awareness" && body.clientId && typeof body.update === "string") {
    const clientId = String(body.clientId).slice(0, 40);
    await prisma.$executeRaw`
      INSERT INTO middocs.awareness (document_id, client_id, update_b64, updated_at)
      VALUES (${doc.id}::uuid, ${clientId}, ${body.update}, now())
      ON CONFLICT (document_id, client_id)
      DO UPDATE SET update_b64 = ${body.update}, updated_at = now()`;
    res.json({ ok: true });
    return;
  }

  if (body.type === "signal") {
    const payload = JSON.stringify({
      emoji: body.emoji || "",
      clientId: body.clientId || "",
      index: body.index,
      length: body.length,
    });
    const inserted = await prisma.$queryRaw<{ id: number }[]>`
      INSERT INTO middocs.signals (document_id, kind, payload)
      VALUES (${doc.id}::uuid, ${String(body.kind || "signal").slice(0, 24)}, ${payload})
      RETURNING id`;
    const id = Number(inserted[0]?.id ?? 0);
    await prisma.$executeRaw`DELETE FROM middocs.signals WHERE document_id = ${doc.id}::uuid AND id < ${id - 200}`;
    res.json({ ok: true, id });
    return;
  }

  res.status(400).json({ error: "Unknown sync operation" });
}));
