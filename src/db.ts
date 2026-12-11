import { Pool } from 'pg';

export interface AccountEntry {
	id?: number;
	token: string;
	label: string;
	createdAt?: string;
}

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
		CREATE TABLE IF NOT EXISTS accounts (
			id SERIAL PRIMARY KEY,
			token TEXT UNIQUE NOT NULL,
			label TEXT NOT NULL DEFAULT 'Account',
			created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
		);
	`);
	await p.query(`
		CREATE TABLE IF NOT EXISTS app_settings (
			key TEXT PRIMARY KEY,
			value TEXT,
			updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
		);
	`);
	dbReady = true;
	console.log('[DB] Supabase PostgreSQL connected & schema ready.');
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

export async function listAccounts(): Promise<AccountEntry[]> {
	if (!isDbConfigured()) return [];
	const res = await getPool().query<{ id: number; token: string; label: string; created_at: Date }>(
		'SELECT id, token, label, created_at FROM accounts ORDER BY id ASC'
	);
	return res.rows.map((r) => ({
		id: r.id,
		token: r.token,
		label: r.label,
		createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
	}));
}

export async function upsertAccount(token: string, label: string): Promise<AccountEntry> {
	const trimmed = token.trim();
	const safeLabel = (label || 'Account').trim() || 'Account';
	const res = await getPool().query<{ id: number; token: string; label: string; created_at: Date }>(
		`INSERT INTO accounts (token, label)
		 VALUES ($1, $2)
		 ON CONFLICT (token) DO UPDATE SET label = EXCLUDED.label
		 RETURNING id, token, label, created_at`,
		[trimmed, safeLabel]
	);
	const row = res.rows[0];
	return {
		id: row.id,
		token: row.token,
		label: row.label,
		createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
	};
}

export async function deleteAccount(token: string): Promise<void> {
	await getPool().query('DELETE FROM accounts WHERE token = $1', [token.trim()]);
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

export async function closeDb(): Promise<void> {
	if (pool) {
		await pool.end();
		pool = null;
		dbReady = false;
	}
}
