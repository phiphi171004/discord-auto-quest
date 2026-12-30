import crypto from 'node:crypto';
import { Pool } from 'pg';

export interface AccountEntry {
	id: number;
	userId?: number;
	token: string;
	label: string;
	createdAt?: string;
}

export interface PublicAccountEntry {
	id: number;
	label: string;
	createdAt?: string;
}

export type WebUserRole = 'admin' | 'user';

export interface WebUser {
	id: number;
	username: string;
	role: WebUserRole;
	isActive: boolean;
	createdAt: string;
}

export interface KeyPoolEntry {
	id: number;
	apiKey: string;
	email: string | null;
	status: 'active' | 'exhausted' | 'invalid';
	creditsBalance: number | null;
	planName: string | null;
	dailySolves: number | null;
	remainingToday: number | null;
	lastError: string | null;
	assignedUserId: number | null;
	assignedUsername: string | null;
	assignedAt: string | null;
	createdAt: string;
}

export interface WebUserWithHash extends WebUser {
	passwordHash: string;
}

const SESSION_TTL_SEC = 30 * 24 * 60 * 60;

let pool: Pool | null = null;
let dbReady = false;

function getDatabaseUrl(): string {
	return (process.env.DATABASE_URL || '').trim();
}

export function isDbConfigured(): boolean {
	return Boolean(getDatabaseUrl());
}

export function isDbReady(): boolean {
	return dbReady;
}

export function hashPassword(password: string): string {
	const salt = crypto.randomBytes(16).toString('hex');
	const derived = crypto.scryptSync(password, salt, 64).toString('hex');
	return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
	const parts = String(storedHash || '').split('$');
	if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
	const [, salt, hex] = parts;
	if (!salt || !hex) return false;
	const expected = Buffer.from(hex, 'hex');
	const actual = crypto.scryptSync(password, salt, expected.length);
	if (actual.length !== expected.length) return false;
	return crypto.timingSafeEqual(actual, expected);
}

function sha256Hex(input: string): string {
	return crypto.createHash('sha256').update(input).digest('hex');
}

export function normalizeUsername(raw: string): string {
	return String(raw || '').trim().toLowerCase();
}

function getPool(): Pool {
	if (pool) return pool;
	const connectionString = getDatabaseUrl();
	if (!connectionString) {
		throw new Error('DATABASE_URL is not configured');
	}
	const isLocalDb = /localhost|127\.0\.0\.1/.test(connectionString);
	pool = new Pool({
		connectionString,
		ssl: isLocalDb ? undefined : { rejectUnauthorized: false },
		max: 10,
		idleTimeoutMillis: 30_000,
		connectionTimeoutMillis: 10_000,
	});
	pool.on('error', (err) => {
		console.error('[DB Pool Error]:', err?.message || err);
	});
	return pool;
}

export async function initDb(): Promise<void> {
	if (!isDbConfigured()) {
		console.warn('[DB] DATABASE_URL chưa được cấu hình — server chạy ở chế độ chỉ đọc/tạm thời cho đến khi có DATABASE_URL.');
		return;
	}
	const p = getPool();

	await p.query(`
		CREATE TABLE IF NOT EXISTS web_users (
			id SERIAL PRIMARY KEY,
			username TEXT UNIQUE NOT NULL,
			password_hash TEXT NOT NULL,
			role TEXT NOT NULL DEFAULT 'user',
			is_active BOOLEAN NOT NULL DEFAULT TRUE,
			created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
		);
	`);

	await p.query(`
		CREATE TABLE IF NOT EXISTS web_sessions (
			token_hash TEXT PRIMARY KEY,
			user_id INTEGER NOT NULL REFERENCES web_users(id) ON DELETE CASCADE,
			expires_at TIMESTAMPTZ NOT NULL,
			last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
			ip TEXT,
			user_agent TEXT
		);
	`);
	await p.query('CREATE INDEX IF NOT EXISTS idx_web_sessions_user_id ON web_sessions(user_id);');
	await p.query('CREATE INDEX IF NOT EXISTS idx_web_sessions_expires_at ON web_sessions(expires_at);');

	await p.query(`
		CREATE TABLE IF NOT EXISTS accounts (
			id SERIAL PRIMARY KEY,
			user_id INTEGER REFERENCES web_users(id) ON DELETE CASCADE,
			token TEXT NOT NULL,
			label TEXT NOT NULL DEFAULT 'Account',
			created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
		);
	`);

	// Migrate schema cũ (chưa có user_id và UNIQUE(token) toàn cục) sang multi-user
	await p.query('ALTER TABLE accounts ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES web_users(id) ON DELETE CASCADE;');
	await p.query('ALTER TABLE accounts DROP CONSTRAINT IF EXISTS accounts_token_key;');
	await p.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_user_token ON accounts(user_id, token);');

	await p.query(`
		CREATE TABLE IF NOT EXISTS app_settings (
			key TEXT PRIMARY KEY,
			value TEXT,
			updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
		);
	`);

	await p.query(`
		CREATE TABLE IF NOT EXISTS nonecap_key_pool (
			id SERIAL PRIMARY KEY,
			api_key TEXT UNIQUE NOT NULL,
			email TEXT,
			status TEXT NOT NULL DEFAULT 'active',
			credits_balance INTEGER,
			plan_name TEXT,
			daily_solves INTEGER,
			remaining_today INTEGER,
			last_error TEXT,
			assigned_user_id INTEGER REFERENCES web_users(id) ON DELETE SET NULL,
			assigned_at TIMESTAMPTZ,
			created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
		);
	`);
	await p.query('CREATE INDEX IF NOT EXISTS idx_nonecap_key_pool_assigned ON nonecap_key_pool(assigned_user_id);');

	// Bật RLS trên toàn bộ bảng trong schema public để chặn PostgREST anon key đọc trực tiếp.
	// Kết nối pg của server (role postgres/service) vẫn hoạt động bình thường.
	await p.query('ALTER TABLE web_users ENABLE ROW LEVEL SECURITY;');
	await p.query('ALTER TABLE web_sessions ENABLE ROW LEVEL SECURITY;');
	await p.query('ALTER TABLE accounts ENABLE ROW LEVEL SECURITY;');
	await p.query('ALTER TABLE app_settings ENABLE ROW LEVEL SECURITY;');
	await p.query('ALTER TABLE nonecap_key_pool ENABLE ROW LEVEL SECURITY;');

	// Seed admin mặc định khi chưa có user nào trong DB
	const countRes = await p.query<{ cnt: string }>('SELECT COUNT(*)::text AS cnt FROM web_users');
	let adminId: number | null = null;
	if (Number(countRes.rows[0]?.cnt || 0) === 0) {
		const adminUser = normalizeUsername(process.env.ADMIN_USER || 'admin') || 'admin';
		const envPass = (process.env.ADMIN_PASS || process.env.WEB_PASS || '').trim();
		const adminPass = envPass || crypto.randomBytes(12).toString('base64url');
		if (!envPass) {
			console.warn(
				`[Auth] Chưa đặt ADMIN_PASS/WEB_PASS — đã sinh mật khẩu admin ngẫu nhiên một lần cho "${adminUser}": ${adminPass} (hãy đặt ADMIN_PASS hoặc đổi ngay sau khi đăng nhập!)`
			);
		}
		const inserted = await p.query<{ id: number }>(
			`INSERT INTO web_users (username, password_hash, role, is_active)
			 VALUES ($1, $2, 'admin', TRUE)
			 RETURNING id`,
			[adminUser, hashPassword(adminPass)]
		);
		adminId = inserted.rows[0].id;
		console.log(`[Auth] Đã tạo tài khoản admin mặc định: ${adminUser}`);
	} else {
		const adm = await p.query<{ id: number }>(
			`SELECT id FROM web_users WHERE role = 'admin' ORDER BY id ASC LIMIT 1`
		);
		adminId = adm.rows[0]?.id ?? null;
	}

	// Gán dữ liệu cũ (accounts không có user_id + proxy/nonecap_keys toàn cục) về admin đầu tiên
	if (adminId !== null) {
		await p.query('UPDATE accounts SET user_id = $1 WHERE user_id IS NULL', [adminId]);
		const legacyProxy = await getSetting('proxy');
		const adminProxy = await getSetting(`user:${adminId}:proxy`);
		if (legacyProxy && !adminProxy) {
			await setSetting(`user:${adminId}:proxy`, legacyProxy);
		}
		const legacyNonecap = await getSetting('nonecap_keys');
		const adminNonecap = await getSetting(`user:${adminId}:nonecap_keys`);
		if (legacyNonecap && !adminNonecap) {
			await setSetting(`user:${adminId}:nonecap_keys`, legacyNonecap);
		}
	}

	// Dọn session hết hạn lúc boot
	await p.query('DELETE FROM web_sessions WHERE expires_at <= NOW()');

	dbReady = true;
	console.log('[DB] Supabase PostgreSQL connected & multi-user schema ready.');
}

export async function checkDbHealth(): Promise<{ configured: boolean; connected: boolean; error?: string }> {
	if (!isDbConfigured()) {
		return { configured: false, connected: false, error: 'DATABASE_URL not set' };
	}
	try {
		await getPool().query('SELECT 1');
		dbReady = true;
		return { configured: true, connected: true };
	} catch (err: any) {
		dbReady = false;
		return { configured: true, connected: false, error: err?.message || 'DB query failed' };
	}
}

function mapUserRow(r: any): WebUser {
	return {
		id: Number(r.id),
		username: r.username,
		role: r.role === 'admin' ? 'admin' : 'user',
		isActive: Boolean(r.is_active),
		createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
	};
}

export async function findUserByUsername(username: string): Promise<WebUserWithHash | null> {
	if (!isDbConfigured()) return null;
	const norm = normalizeUsername(username);
	if (!norm) return null;
	const res = await getPool().query(
		'SELECT id, username, password_hash, role, is_active, created_at FROM web_users WHERE username = $1',
		[norm]
	);
	const row = res.rows[0];
	if (!row) return null;
	return { ...mapUserRow(row), passwordHash: row.password_hash };
}

export async function listUsers(): Promise<(WebUser & { accountCount: number })[]> {
	if (!isDbConfigured()) return [];
	const res = await getPool().query(`
		SELECT u.id, u.username, u.role, u.is_active, u.created_at,
		       COUNT(a.id)::int AS account_count
		FROM web_users u
		LEFT JOIN accounts a ON a.user_id = u.id
		GROUP BY u.id
		ORDER BY u.id ASC
	`);
	return res.rows.map((r) => ({
		...mapUserRow(r),
		accountCount: Number(r.account_count || 0),
	}));
}

export async function createUser(username: string, password: string, role: WebUserRole = 'user'): Promise<WebUser> {
	const norm = normalizeUsername(username);
	if (!/^[a-z0-9._-]{3,32}$/.test(norm)) {
		throw new Error('Username phải dài 3-32 ký tự (chữ thường, số, ., _, -)');
	}
	if (String(password || '').length < 6) {
		throw new Error('Mật khẩu phải tối thiểu 6 ký tự');
	}
	const safeRole: WebUserRole = role === 'admin' ? 'admin' : 'user';
	try {
		const res = await getPool().query(
			`INSERT INTO web_users (username, password_hash, role, is_active)
			 VALUES ($1, $2, $3, TRUE)
			 RETURNING id, username, role, is_active, created_at`,
			[norm, hashPassword(password), safeRole]
		);
		return mapUserRow(res.rows[0]);
	} catch (err: any) {
		if (err?.code === '23505') {
			throw new Error(`Username "${norm}" đã tồn tại`);
		}
		throw err;
	}
}

export async function updateUserPassword(userId: number, newPassword: string): Promise<void> {
	if (String(newPassword || '').length < 6) {
		throw new Error('Mật khẩu mới phải tối thiểu 6 ký tự');
	}
	await getPool().query('UPDATE web_users SET password_hash = $1 WHERE id = $2', [
		hashPassword(newPassword),
		userId,
	]);
	await deleteUserSessions(userId);
}

export async function setUserActive(userId: number, isActive: boolean): Promise<void> {
	await getPool().query('UPDATE web_users SET is_active = $1 WHERE id = $2', [Boolean(isActive), userId]);
	if (!isActive) {
		await deleteUserSessions(userId);
	}
}

export async function deleteUser(userId: number): Promise<void> {
	await getPool().query('DELETE FROM web_users WHERE id = $1', [userId]);
	await getPool().query('DELETE FROM app_settings WHERE key LIKE $1', [`user:${userId}:%`]);
}

export async function createSession(userId: number, ip?: string | null, userAgent?: string | null): Promise<string> {
	const rawSid = crypto.randomBytes(32).toString('hex');
	const tokenHash = sha256Hex(rawSid);
	await getPool().query(
		`INSERT INTO web_sessions (token_hash, user_id, expires_at, last_seen_at, ip, user_agent)
		 VALUES ($1, $2, NOW() + ($3 || ' seconds')::interval, NOW(), $4, $5)`,
		[tokenHash, userId, String(SESSION_TTL_SEC), ip || null, (userAgent || '').slice(0, 240) || null]
	);
	return rawSid;
}

export async function getSessionUser(rawSid?: string | null): Promise<WebUser | null> {
	if (!rawSid || !isDbConfigured()) return null;
	const tokenHash = sha256Hex(rawSid);
	const res = await getPool().query(
		`SELECT u.id, u.username, u.role, u.is_active, u.created_at
		 FROM web_sessions s
		 JOIN web_users u ON u.id = s.user_id
		 WHERE s.token_hash = $1 AND s.expires_at > NOW() AND u.is_active = TRUE`,
		[tokenHash]
	);
	const row = res.rows[0];
	if (!row) return null;
	// Sliding touch không chặn response
	getPool()
		.query('UPDATE web_sessions SET last_seen_at = NOW() WHERE token_hash = $1', [tokenHash])
		.catch(() => {});
	return mapUserRow(row);
}

export async function deleteSession(rawSid?: string | null): Promise<void> {
	if (!rawSid || !isDbConfigured()) return;
	await getPool().query('DELETE FROM web_sessions WHERE token_hash = $1', [sha256Hex(rawSid)]);
}

export async function deleteUserSessions(userId: number): Promise<void> {
	if (!isDbConfigured()) return;
	await getPool().query('DELETE FROM web_sessions WHERE user_id = $1', [userId]);
}

export async function listAccounts(userId: number): Promise<AccountEntry[]> {
	if (!isDbConfigured()) return [];
	const res = await getPool().query<{ id: number; user_id: number; token: string; label: string; created_at: Date }>(
		'SELECT id, user_id, token, label, created_at FROM accounts WHERE user_id = $1 ORDER BY id ASC',
		[userId]
	);
	return res.rows.map((r) => ({
		id: r.id,
		userId: r.user_id,
		token: r.token,
		label: r.label,
		createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
	}));
}

export async function getOwnedAccount(userId: number, accountId: number): Promise<AccountEntry | null> {
	if (!isDbConfigured() || !Number.isInteger(accountId) || accountId <= 0) return null;
	const res = await getPool().query<{ id: number; user_id: number; token: string; label: string; created_at: Date }>(
		'SELECT id, user_id, token, label, created_at FROM accounts WHERE user_id = $1 AND id = $2 LIMIT 1',
		[userId, accountId]
	);
	const r = res.rows[0];
	if (!r) return null;
	return {
		id: r.id,
		userId: r.user_id,
		token: r.token,
		label: r.label,
		createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
	};
}

export async function deleteAccountById(userId: number, accountId: number): Promise<AccountEntry | null> {
	const existing = await getOwnedAccount(userId, accountId);
	if (!existing) return null;
	await getPool().query('DELETE FROM accounts WHERE user_id = $1 AND id = $2', [userId, accountId]);
	return existing;
}

export function toPublicAccount(a: AccountEntry): PublicAccountEntry {
	return { id: a.id, label: a.label, createdAt: a.createdAt };
}

export async function userOwnsToken(userId: number, token: string): Promise<boolean> {
	if (!isDbConfigured()) return false;
	const res = await getPool().query(
		'SELECT 1 FROM accounts WHERE user_id = $1 AND token = $2 LIMIT 1',
		[userId, token.trim()]
	);
	return res.rows.length > 0;
}

export async function upsertAccount(userId: number, token: string, label: string): Promise<AccountEntry> {
	const trimmed = token.trim();
	const safeLabel = (label || 'Account').trim() || 'Account';
	const res = await getPool().query<{ id: number; user_id: number; token: string; label: string; created_at: Date }>(
		`INSERT INTO accounts (user_id, token, label)
		 VALUES ($1, $2, $3)
		 ON CONFLICT (user_id, token) DO UPDATE SET label = EXCLUDED.label
		 RETURNING id, user_id, token, label, created_at`,
		[userId, trimmed, safeLabel]
	);
	const row = res.rows[0];
	return {
		id: row.id,
		userId: row.user_id,
		token: row.token,
		label: row.label,
		createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
	};
}

export async function deleteAccount(userId: number, token: string): Promise<void> {
	await getPool().query('DELETE FROM accounts WHERE user_id = $1 AND token = $2', [userId, token.trim()]);
}

export async function getSetting(key: string): Promise<string | null> {
	if (!isDbConfigured()) return null;
	const res = await getPool().query<{ value: string | null }>(
		'SELECT value FROM app_settings WHERE key = $1',
		[key]
	);
	return res.rows[0]?.value ?? null;
}

export async function setSetting(key: string, value: string | null): Promise<void> {
	if (!isDbConfigured()) return;
	if (value === null || value === '') {
		await getPool().query('DELETE FROM app_settings WHERE key = $1', [key]);
		return;
	}
	await getPool().query(
		`INSERT INTO app_settings (key, value, updated_at)
		 VALUES ($1, $2, NOW())
		 ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
		[key, value]
	);
}

function mapKeyPoolRow(r: any): KeyPoolEntry {
	return {
		id: Number(r.id),
		apiKey: r.api_key,
		email: r.email ?? null,
		status: r.status === 'exhausted' || r.status === 'invalid' ? r.status : 'active',
		creditsBalance: r.credits_balance !== null && r.credits_balance !== undefined ? Number(r.credits_balance) : null,
		planName: r.plan_name ?? null,
		dailySolves: r.daily_solves !== null && r.daily_solves !== undefined ? Number(r.daily_solves) : null,
		remainingToday: r.remaining_today !== null && r.remaining_today !== undefined ? Number(r.remaining_today) : null,
		lastError: r.last_error ?? null,
		assignedUserId: r.assigned_user_id !== null && r.assigned_user_id !== undefined ? Number(r.assigned_user_id) : null,
		assignedUsername: r.assigned_username ?? null,
		assignedAt: r.assigned_at instanceof Date ? r.assigned_at.toISOString() : r.assigned_at ? String(r.assigned_at) : null,
		createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
	};
}

export async function listKeyPool(): Promise<KeyPoolEntry[]> {
	if (!isDbConfigured()) return [];
	const res = await getPool().query(`
		SELECT k.*, u.username AS assigned_username
		FROM nonecap_key_pool k
		LEFT JOIN web_users u ON u.id = k.assigned_user_id
		ORDER BY k.id DESC
	`);
	return res.rows.map(mapKeyPoolRow);
}

export async function getKeyPoolItem(id: number): Promise<KeyPoolEntry | null> {
	if (!isDbConfigured() || !Number.isInteger(id) || id <= 0) return null;
	const res = await getPool().query(
		`SELECT k.*, u.username AS assigned_username
		 FROM nonecap_key_pool k
		 LEFT JOIN web_users u ON u.id = k.assigned_user_id
		 WHERE k.id = $1 LIMIT 1`,
		[id]
	);
	return res.rows[0] ? mapKeyPoolRow(res.rows[0]) : null;
}

export async function upsertKeyPoolItem(input: {
	apiKey: string;
	email?: string | null;
	status?: 'active' | 'exhausted' | 'invalid';
	creditsBalance?: number | null;
	planName?: string | null;
	dailySolves?: number | null;
	remainingToday?: number | null;
	lastError?: string | null;
}): Promise<KeyPoolEntry> {
	const res = await getPool().query(
		`INSERT INTO nonecap_key_pool (api_key, email, status, credits_balance, plan_name, daily_solves, remaining_today, last_error)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
		 ON CONFLICT (api_key) DO UPDATE SET
			email = COALESCE(EXCLUDED.email, nonecap_key_pool.email),
			status = EXCLUDED.status,
			credits_balance = COALESCE(EXCLUDED.credits_balance, nonecap_key_pool.credits_balance),
			plan_name = COALESCE(EXCLUDED.plan_name, nonecap_key_pool.plan_name),
			daily_solves = COALESCE(EXCLUDED.daily_solves, nonecap_key_pool.daily_solves),
			remaining_today = COALESCE(EXCLUDED.remaining_today, nonecap_key_pool.remaining_today),
			last_error = EXCLUDED.last_error
		 RETURNING *`,
		[
			input.apiKey.trim(),
			input.email ?? null,
			input.status ?? 'active',
			input.creditsBalance ?? null,
			input.planName ?? null,
			input.dailySolves ?? null,
			input.remainingToday ?? null,
			input.lastError ?? null,
		]
	);
	return mapKeyPoolRow(res.rows[0]);
}

export async function assignKeyPoolItem(keyId: number, userId: number): Promise<KeyPoolEntry | null> {
	const res = await getPool().query(
		`UPDATE nonecap_key_pool
		 SET assigned_user_id = $2, assigned_at = NOW()
		 WHERE id = $1
		 RETURNING *`,
		[keyId, userId]
	);
	return res.rows[0] ? mapKeyPoolRow(res.rows[0]) : null;
}

export async function assignKeyPoolBulk(userId: number, count: number): Promise<KeyPoolEntry[]> {
	const safeCount = Math.max(1, Math.min(100, Math.floor(count)));
	const res = await getPool().query(
		`WITH picked AS (
			SELECT id FROM nonecap_key_pool
			WHERE assigned_user_id IS NULL AND status = 'active'
			ORDER BY id ASC
			LIMIT $2
			FOR UPDATE SKIP LOCKED
		)
		UPDATE nonecap_key_pool k
		SET assigned_user_id = $1, assigned_at = NOW()
		FROM picked
		WHERE k.id = picked.id
		RETURNING k.*`,
		[userId, safeCount]
	);
	return res.rows.map(mapKeyPoolRow);
}

export async function revokeKeyPoolItem(keyId: number): Promise<KeyPoolEntry | null> {
	const prev = await getKeyPoolItem(keyId);
	if (!prev) return null;
	await getPool().query(
		`UPDATE nonecap_key_pool SET assigned_user_id = NULL, assigned_at = NULL WHERE id = $1`,
		[keyId]
	);
	return prev;
}

export async function deleteKeyPoolItem(keyId: number): Promise<KeyPoolEntry | null> {
	const prev = await getKeyPoolItem(keyId);
	if (!prev) return null;
	await getPool().query('DELETE FROM nonecap_key_pool WHERE id = $1', [keyId]);
	return prev;
}

export async function purgeDeadKeyPool(): Promise<KeyPoolEntry[]> {
	const res = await getPool().query(
		`DELETE FROM nonecap_key_pool WHERE status <> 'active' RETURNING *`
	);
	return res.rows.map(mapKeyPoolRow);
}

export async function unassignKeyIfOwned(userId: number, apiKey: string): Promise<void> {
	if (!isDbConfigured() || !apiKey) return;
	await getPool().query(
		`UPDATE nonecap_key_pool SET assigned_user_id = NULL, assigned_at = NULL WHERE api_key = $1 AND assigned_user_id = $2`,
		[apiKey.trim(), userId]
	);
}

export async function closeDb(): Promise<void> {
	if (pool) {
		await pool.end();
		pool = null;
		dbReady = false;
	}
}
