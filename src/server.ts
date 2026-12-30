import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';

// Tự động nạp file .env khi chạy local (không ghi đè env thật do Render cấp)
(function loadDotEnv() {
	try {
		const envPath = path.resolve(process.cwd(), '.env');
		if (!fs.existsSync(envPath)) return;
		const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
		for (const rawLine of lines) {
			const line = rawLine.trim();
			if (!line || line.startsWith('#')) continue;
			const eq = line.indexOf('=');
			if (eq <= 0) continue;
			const key = line.slice(0, eq).trim();
			let val = line.slice(eq + 1).trim();
			if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
				val = val.slice(1, -1);
			}
			if (key && !(key in process.env)) {
				process.env[key] = val;
			}
		}
	} catch {}
})();

import {
	HieuTool,
	isSupportedTaskType,
	Quest,
	ClaimRewardOutcome,
	setProxy,
	getProxy,
	normalizeProxyUrl,
	maskProxyUrl,
	fetchWithProxyTransport,
	loginDiscordAccount,
	sendDiscordMfaSms,
	submitDiscordMfa,
	getNonecapKeyPool,
	setNonecapKeyPool,
	checkNonecapKey,
	maskNonecapKey,
	runWithEngineContext,
	EngineUserContext,
	NonecapKeyEntry,
} from './engine';
import {
	initDb,
	checkDbHealth,
	isDbConfigured,
	WebUser,
	AccountEntry,
	hashPassword,
	findUserByUsername,
	verifyPassword,
	normalizeUsername,
	listUsers,
	createUser,
	updateUserPassword,
	setUserActive,
	deleteUser,
	createSession,
	getSessionUser,
	deleteSession,
	listAccounts,
	getOwnedAccount,
	deleteAccountById,
	toPublicAccount,
	upsertAccount,
	listKeyPool,
	getKeyPoolItem,
	upsertKeyPoolItem,
	assignKeyPoolItem,
	assignKeyPoolBulk,
	revokeKeyPoolItem,
	deleteKeyPoolItem,
	purgeDeadKeyPool,
	unassignKeyIfOwned,
	KeyPoolEntry,
	getSetting,
	setSetting,
	closeDb,
} from './db';

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const PUBLIC_INDEX_PATH = path.resolve(__dirname, '..', 'public', 'index.html');
const PUBLIC_APP_JS_PATH = path.resolve(__dirname, '..', 'public', 'app.js');
const SESSION_COOKIE_NAME = 'piupiu_sid';
const SESSION_MAX_AGE_SEC = 30 * 24 * 60 * 60;
const MAX_RECENT_LOGS = 80;
const MAX_TOKENS_PER_BATCH = 20;
const MAX_NONECAP_KEYS_PER_BATCH = 10;

// Hash giả lập để thời gian verifyPassword luôn đồng đều khi username không tồn tại (chống timing enumeration).
const DUMMY_PASSWORD_HASH = hashPassword('dummy-constant-time-pad-value');

const CSP_POLICY = [
	"default-src 'self'",
	"script-src 'self'",
	"style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
	"font-src 'self' https://fonts.gstatic.com",
	"img-src 'self' https://cdn.discordapp.com data:",
	"connect-src 'self'",
	"object-src 'none'",
	"base-uri 'self'",
	"form-action 'self'",
	"frame-ancestors 'none'",
].join('; ');

class HttpError extends Error {
	status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

interface LiveQuestState {
	state?: string;
	progress?: number;
	target?: number;
}

interface UserRuntime {
	userId: number;
	settingsLoaded: boolean;
	isRunning: boolean;
	singleRunAborted: boolean;
	runningSingleQuests: Set<string>;
	botPoolByAccountId: Map<number, HieuTool>;
	activeAccountIds: Set<number>;
	liveQuestStates: Map<number, Map<string, LiveQuestState>>;
	recentLogs: { message: string; type: string; timestamp: string }[];
	sseClients: http.ServerResponse[];
	engineCtx: EngineUserContext;
}

const userRuntimes = new Map<number, UserRuntime>();

// shortcut: in-memory login throttle resets on restart and is per-instance; move to Redis/DB if horizontally scaled
const loginAttemptsByIpUser = new Map<string, { count: number; resetAt: number }>();
const loginAttemptsByUser = new Map<string, { count: number; resetAt: number }>();
const LOGIN_MAX_PER_IP_USER = 8;
const LOGIN_MAX_PER_USER = 15;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

function isPrivateOrBlockedIp(ipRaw: string): boolean {
	const ip = ipRaw.trim().toLowerCase();
	if (!ip) return true;
	if (ip.startsWith('::ffff:')) {
		return isPrivateOrBlockedIp(ip.slice(7));
	}
	const ver = net.isIP(ip);
	if (ver === 4) {
		const parts = ip.split('.').map(Number);
		if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
		const [a, b] = parts;
		if (a === 0 || a === 10 || a === 127) return true;
		if (a === 169 && b === 254) return true; // link-local / cloud metadata
		if (a === 172 && b >= 16 && b <= 31) return true;
		if (a === 192 && b === 168) return true;
		if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
		if (a >= 224) return true; // multicast / reserved
		return false;
	}
	if (ver === 6) {
		if (ip === '::' || ip === '::1') return true;
		if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // ULA
		if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) return true; // link-local
		return false;
	}
	return true;
}

async function validateProxyUrlForSsrf(rawProxy?: string | null): Promise<string | null> {
	const normalized = normalizeProxyUrl(rawProxy);
	if (!normalized) return null;
	let parsed: URL;
	try {
		parsed = new URL(normalized);
	} catch {
		throw new HttpError(400, 'Định dạng Proxy URL không hợp lệ');
	}
	if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(parsed.protocol)) {
		throw new HttpError(400, 'Chỉ hỗ trợ proxy http, https hoặc socks5');
	}
	const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
	if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
		throw new HttpError(400, 'Không được dùng địa chỉ nội bộ / localhost làm proxy');
	}
	if (net.isIP(host)) {
		if (isPrivateOrBlockedIp(host)) {
			throw new HttpError(400, 'Không được dùng IP nội bộ / loopback / metadata làm proxy');
		}
		return normalized;
	}
	let addrs: dns.LookupAddress[];
	try {
		addrs = await dns.promises.lookup(host, { all: true });
	} catch {
		throw new HttpError(400, 'Không phân giải được tên miền proxy');
	}
	if (!addrs.length || addrs.some((a) => isPrivateOrBlockedIp(a.address))) {
		throw new HttpError(400, 'Tên miền proxy trỏ về IP nội bộ không được phép');
	}
	return normalized;
}

function isRequestHttps(req: http.IncomingMessage): boolean {
	return (
		String(req.headers['x-forwarded-proto'] || '').toLowerCase().split(',')[0].trim() === 'https' ||
		Boolean((req.socket as any)?.encrypted)
	);
}

function applySecurityHeaders(req: http.IncomingMessage, res: http.ServerResponse) {
	res.setHeader('Content-Security-Policy', CSP_POLICY);
	res.setHeader('X-Frame-Options', 'DENY');
	res.setHeader('X-Content-Type-Options', 'nosniff');
	res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
	res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
	if (isRequestHttps(req)) {
		res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
	}
}

function isSameOriginAllowed(req: http.IncomingMessage): boolean {
	const origin = req.headers.origin;
	if (!origin) return true;
	const host = req.headers.host;
	if (!host) return false;
	try {
		return new URL(origin).host === host;
	} catch {
		return false;
	}
}

function userProxySettingKey(userId: number): string {
	return `user:${userId}:proxy`;
}

function userNonecapSettingKey(userId: number): string {
	return `user:${userId}:nonecap_keys`;
}

function getOrCreateRuntime(userId: number): UserRuntime {
	let rt = userRuntimes.get(userId);
	if (rt) return rt;
	const created: UserRuntime = {
		userId,
		settingsLoaded: false,
		isRunning: false,
		singleRunAborted: false,
		runningSingleQuests: new Set(),
		botPoolByAccountId: new Map(),
		activeAccountIds: new Set(),
		liveQuestStates: new Map(),
		recentLogs: [],
		sseClients: [],
		engineCtx: {
			proxyUrl: null,
			nonecapKeys: [],
			nonecapCursor: 0,
			onLog: (message, type) => broadcastLog(created, message, type),
			onNonecapChange: () => {
				setSetting(userNonecapSettingKey(userId), JSON.stringify(created.engineCtx.nonecapKeys)).catch((err: any) => {
					console.error(`[NoneCap][u:${userId}] Không lưu được trạng thái key vào DB:`, err?.message || err);
				});
			},
		},
	};
	userRuntimes.set(userId, created);
	return created;
}

async function ensureUserRuntime(userId: number): Promise<UserRuntime> {
	const rt = getOrCreateRuntime(userId);
	if (rt.settingsLoaded) return rt;
	rt.settingsLoaded = true;
	try {
		const savedProxy = await getSetting(userProxySettingKey(userId));
		if (savedProxy) {
			rt.engineCtx.proxyUrl = normalizeProxyUrl(savedProxy) ?? null;
		}
		const rawKeys = await getSetting(userNonecapSettingKey(userId));
		if (rawKeys) {
			const parsed = JSON.parse(rawKeys);
			if (Array.isArray(parsed)) {
				runWithEngineContext(rt.engineCtx, () => setNonecapKeyPool(parsed as NonecapKeyEntry[]));
			}
		}
	} catch (err: any) {
		console.error(`[Runtime][u:${userId}] Lỗi nạp settings từ DB:`, err?.message || err);
	}
	return rt;
}

function getOrCreateBot(rt: UserRuntime, account: AccountEntry): HieuTool {
	let bot = rt.botPoolByAccountId.get(account.id);
	if (!bot) {
		bot = new HieuTool(account.token);
		rt.botPoolByAccountId.set(account.id, bot);
	}
	return bot;
}

function recordLiveQuestState(rt: UserRuntime, accountId: number, questId: string, patch: LiveQuestState) {
	if (!accountId || !questId) return;
	let byQuest = rt.liveQuestStates.get(accountId);
	if (!byQuest) {
		byQuest = new Map();
		rt.liveQuestStates.set(accountId, byQuest);
	}
	const prev = byQuest.get(questId) ?? {};
	byQuest.set(questId, {
		...prev,
		...(patch.state !== undefined ? { state: patch.state } : {}),
		...(typeof patch.progress === 'number' ? { progress: patch.progress } : {}),
		...(typeof patch.target === 'number' ? { target: patch.target } : {}),
	});
}

function clearRunningLiveStates(rt: UserRuntime) {
	rt.activeAccountIds.clear();
	for (const byQuest of rt.liveQuestStates.values()) {
		for (const [qid, entry] of byQuest.entries()) {
			if (entry.state === 'working' || entry.state === 'claiming' || entry.state === 'waiting') {
				byQuest.delete(qid);
			}
		}
	}
}

function getLiveRunSnapshot(rt: UserRuntime) {
	const questStates: Record<string, Record<string, LiveQuestState>> = {};
	for (const [accId, byQuest] of rt.liveQuestStates.entries()) {
		if (byQuest.size === 0) continue;
		questStates[String(accId)] = Object.fromEntries(byQuest.entries());
	}
	return {
		isRunning: rt.isRunning || rt.runningSingleQuests.size > 0,
		runningAccountIds: Array.from(rt.activeAccountIds),
		questStates,
		recentLogs: rt.recentLogs,
	};
}

function sendSSE(rt: UserRuntime, event: string, data: unknown) {
	if (data && typeof data === 'object') {
		const d = data as any;
		const accId = Number(d.accountId);
		if (event === 'quest-state' && accId && d.questId) {
			recordLiveQuestState(rt, accId, d.questId, { state: d.state });
		} else if (event === 'quest-progress' && accId && d.questId) {
			recordLiveQuestState(rt, accId, d.questId, { progress: d.progress, target: d.target });
		} else if (event === 'quests-start' && accId && Array.isArray(d.quests)) {
			for (const q of d.quests) {
				if (q?.id) recordLiveQuestState(rt, accId, q.id, { state: q.state, target: q.target });
			}
		}
	}
	const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
	for (const client of rt.sseClients) {
		try {
			client.write(msg);
		} catch {}
	}
}

function broadcastLog(rt: UserRuntime, message: string, type: 'info' | 'success' | 'warn' | 'error' = 'info') {
	const entry = { message, type, timestamp: new Date().toLocaleTimeString() };
	rt.recentLogs.push(entry);
	if (rt.recentLogs.length > MAX_RECENT_LOGS) {
		rt.recentLogs.splice(0, rt.recentLogs.length - MAX_RECENT_LOGS);
	}
	sendSSE(rt, 'log', entry);
}

function nonecapPublicState(rt: UserRuntime) {
	const pool = rt.engineCtx.nonecapKeys;
	return {
		envKey: false,
		activeCount: pool.filter((e) => e.status === 'active').length,
		keys: pool.map((e, index) => ({
			index,
			maskedKey: maskNonecapKey(e.key),
			status: e.status,
			usedCount: e.usedCount,
			creditsBalance: e.creditsBalance ?? null,
			planName: e.planName ?? null,
			dailySolves: e.dailySolves ?? null,
			remainingToday: e.remainingToday ?? null,
			email: e.email ?? null,
			lastError: e.lastError ?? null,
			updatedAt: e.updatedAt ?? null,
		})),
	};
}

async function persistUserNonecapKeys(rt: UserRuntime, entries: NonecapKeyEntry[]): Promise<void> {
	runWithEngineContext(rt.engineCtx, () => setNonecapKeyPool(entries));
	await setSetting(userNonecapSettingKey(rt.userId), JSON.stringify(rt.engineCtx.nonecapKeys));
}

function publicKeyPoolItem(k: KeyPoolEntry) {
	return {
		id: k.id,
		maskedKey: maskNonecapKey(k.apiKey),
		email: k.email,
		status: k.status,
		creditsBalance: k.creditsBalance,
		planName: k.planName,
		dailySolves: k.dailySolves,
		remainingToday: k.remainingToday,
		lastError: k.lastError,
		assignedUserId: k.assignedUserId,
		assignedUsername: k.assignedUsername,
		assignedAt: k.assignedAt,
		createdAt: k.createdAt,
	};
}

function buildPoolSummary(items: KeyPoolEntry[]) {
	let freeActive = 0;
	let assigned = 0;
	let dead = 0;
	for (const k of items) {
		if (k.status !== 'active') dead++;
		else if (k.assignedUserId !== null) assigned++;
		else freeActive++;
	}
	return { total: items.length, freeActive, assigned, dead };
}

async function syncPoolKeysToUser(userId: number, poolItems: KeyPoolEntry[]): Promise<void> {
	if (!poolItems.length) return;
	const rt = await ensureUserRuntime(userId);
	const current = [...rt.engineCtx.nonecapKeys];
	const existingKeys = new Set(current.map((e) => e.key));
	for (const k of poolItems) {
		if (existingKeys.has(k.apiKey)) continue;
		current.push({
			key: k.apiKey,
			status: k.status,
			usedCount: 0,
			creditsBalance: k.creditsBalance,
			planName: k.planName,
			dailySolves: k.dailySolves,
			remainingToday: k.remainingToday,
			email: k.email,
			lastError: k.lastError,
			updatedAt: new Date().toISOString(),
		});
		existingKeys.add(k.apiKey);
	}
	await persistUserNonecapKeys(rt, current);
	sendSSE(rt, 'nonecap-update', nonecapPublicState(rt));
	broadcastLog(rt, `[NoneCap] Admin vừa cấp thêm ${poolItems.length} key vào tài khoản của bạn`, 'info');
}

async function removePoolKeyFromUser(userId: number, apiKey: string): Promise<void> {
	const rt = await ensureUserRuntime(userId);
	const next = rt.engineCtx.nonecapKeys.filter((e) => e.key !== apiKey);
	if (next.length === rt.engineCtx.nonecapKeys.length) return;
	await persistUserNonecapKeys(rt, next);
	sendSSE(rt, 'nonecap-update', nonecapPublicState(rt));
	broadcastLog(rt, `[NoneCap] Admin đã thu hồi key ${maskNonecapKey(apiKey)}`, 'warn');
}

function isValidIngestRequest(req: http.IncomingMessage): boolean {
	const expected = (process.env.KEY_INGEST_SECRET || '').trim();
	if (!expected) return false;
	const provided = String(req.headers['x-ingest-key'] || '').trim();
	if (!provided) return false;
	const a = Buffer.from(provided);
	const b = Buffer.from(expected);
	return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function handleKeyPoolImport(body: any) {
	const rawItems: Array<{ apiKey: string; email?: string | null }> = [];
	if (Array.isArray(body?.keys)) {
		for (const item of body.keys) {
			if (typeof item === 'string') {
				const k = item.trim();
				if (k) rawItems.push({ apiKey: k });
			} else if (item && typeof item === 'object') {
				const k = String(item.apiKey || item.key || '').trim();
				if (k) rawItems.push({ apiKey: k, email: item.email ? String(item.email).trim() : null });
			}
		}
	} else if (typeof body?.keys === 'string') {
		for (const line of body.keys.split(/[\n\r,;\s]+/)) {
			const k = line.trim();
			if (k) rawItems.push({ apiKey: k });
		}
	} else if (body?.apiKey) {
		const k = String(body.apiKey).trim();
		if (k) rawItems.push({ apiKey: k, email: body.email ? String(body.email).trim() : null });
	}
	if (rawItems.length === 0) throw new HttpError(400, 'Không có key nào để nhập vào kho');
	if (rawItems.length > 50) throw new HttpError(400, 'Tối đa 50 key mỗi lần nhập');

	const imported: ReturnType<typeof publicKeyPoolItem>[] = [];
	for (const item of rawItems) {
		const check = await checkNonecapKey(item.apiKey);
		const saved = await upsertKeyPoolItem({
			apiKey: item.apiKey,
			email: item.email ?? check.email ?? null,
			status: check.status,
			creditsBalance: check.creditsBalance,
			planName: check.planName,
			dailySolves: check.dailySolves,
			remainingToday: check.remainingToday,
			lastError: check.ok ? null : check.error ?? null,
		});
		imported.push(publicKeyPoolItem(saved));
	}
	return imported;
}

function readJsonBody(req: http.IncomingMessage): Promise<any> {
	return new Promise((resolve, reject) => {
		let body = '';
		req.on('data', (chunk) => {
			body += chunk;
			if (body.length > 512 * 1024) {
				req.destroy();
				reject(new HttpError(413, 'Dữ liệu gửi lên quá lớn'));
			}
		});
		req.on('end', () => {
			if (!body.trim()) return resolve({});
			try {
				resolve(JSON.parse(body));
			} catch {
				reject(new HttpError(400, 'JSON không hợp lệ'));
			}
		});
		req.on('error', reject);
	});
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown) {
	res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
	res.end(JSON.stringify(payload));
}

function parseCookies(header?: string): Record<string, string> {
	const out: Record<string, string> = {};
	if (!header) return out;
	for (const part of header.split(';')) {
		const idx = part.indexOf('=');
		if (idx <= 0) continue;
		const k = part.slice(0, idx).trim();
		const v = part.slice(idx + 1).trim();
		if (k) {
			try {
				out[k] = decodeURIComponent(v);
			} catch {
				out[k] = v;
			}
		}
	}
	return out;
}

function setSessionCookie(res: http.ServerResponse, req: http.IncomingMessage, sid: string | null) {
	const parts = [
		`${SESSION_COOKIE_NAME}=${sid ? encodeURIComponent(sid) : ''}`,
		'HttpOnly',
		'Path=/',
		'SameSite=Lax',
		`Max-Age=${sid ? SESSION_MAX_AGE_SEC : 0}`,
	];
	if (isRequestHttps(req)) parts.push('Secure');
	res.setHeader('Set-Cookie', parts.join('; '));
}

function getTrustedClientIp(req: http.IncomingMessage): string {
	// Lấy hop cuối cùng do reverse proxy (Render) nối vào thay vì hop đầu tiên dễ bị client spoof.
	const fwd = String(req.headers['x-forwarded-for'] || '')
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
	if (fwd.length > 0) return fwd[fwd.length - 1];
	return req.socket.remoteAddress || 'unknown';
}

function checkThrottleMap(
	map: Map<string, { count: number; resetAt: number }>,
	key: string,
	max: number
): { allowed: boolean; retryAfterSec?: number } {
	const now = Date.now();
	const rec = map.get(key);
	if (!rec || now >= rec.resetAt) return { allowed: true };
	if (rec.count >= max) {
		return { allowed: false, retryAfterSec: Math.ceil((rec.resetAt - now) / 1000) };
	}
	return { allowed: true };
}

function bumpThrottleMap(map: Map<string, { count: number; resetAt: number }>, key: string) {
	const now = Date.now();
	const rec = map.get(key);
	if (!rec || now >= rec.resetAt) {
		map.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
	} else {
		rec.count += 1;
	}
}

async function resolveRequestUser(req: http.IncomingMessage): Promise<WebUser | null> {
	const cookies = parseCookies(req.headers.cookie);
	const sid = cookies[SESSION_COOKIE_NAME];
	if (!sid) return null;
	return getSessionUser(sid);
}

async function requireOwnedAccount(userId: number, rawAccountId: unknown): Promise<AccountEntry> {
	const id = Number(rawAccountId);
	if (!Number.isInteger(id) || id <= 0) {
		throw new HttpError(400, 'accountId không hợp lệ');
	}
	const acc = await getOwnedAccount(userId, id);
	if (!acc) {
		throw new HttpError(403, 'Tài khoản Discord không tồn tại hoặc không thuộc quyền sở hữu của bạn');
	}
	return acc;
}

async function fetchAccountDetails(token: string) {
	if (!token) throw new HttpError(400, 'No Token provided');
	const bot = new HieuTool(token);
	const user = (await bot.rest.get('/users/@me')) as any;
	let balance = 0;
	try {
		const bal = await bot.getBalance();
		balance = bal.balance;
	} catch {}

	let quests: any[] = [];
	let claimableQuests: any[] = [];
	try {
		const store = await bot.loadQuests();
		const mapQuest = (q: Quest) => ({
			id: q.id,
			name: q.name,
			taskType: q.detectTaskType(),
			reward: q.getRewardLabel(),
			target: q.getTarget(),
			progress: q.getProgress(),
			remaining: q.getRemaining(),
			isCompleted: q.isCompleted(),
			isClaimed: q.isClaimed(),
			isEnrolled: q.isEnrolled(),
			isExpired: q.isExpired(),
		});
		quests = store.pending().map(mapQuest);
		claimableQuests = store.claimable().map(mapQuest);
	} catch (err: any) {
		console.error('Error loading quests for account:', err?.message || err);
	}

	return {
		user: {
			username: user.username,
			id: user.id,
			global_name: user.global_name,
			avatar: user.avatar,
		},
		balance,
		quests,
		claimableQuests,
	};
}

async function verifyAndAddTokens(userId: number, tokens: string[], label?: string, verify: boolean = true) {
	const existing = await listAccounts(userId);
	const existingSet = new Set(existing.map((a) => a.token));
	const results: { success: boolean; error?: string; username?: string }[] = [];

	for (const rawToken of tokens) {
		const trimmed = rawToken.trim();
		if (!trimmed) continue;

		if (existingSet.has(trimmed)) {
			results.push({ success: true, username: 'Already exists' });
			continue;
		}

		if (!verify) {
			const newLabel = label || `Account #${existingSet.size + 1}`;
			await upsertAccount(userId, trimmed, newLabel);
			existingSet.add(trimmed);
			results.push({ success: true, username: newLabel });
			continue;
		}

		try {
			const bot = new HieuTool(trimmed);
			const user = (await bot.rest.get('/users/@me')) as any;
			const newLabel = label || user.global_name || user.username || `Account #${existingSet.size + 1}`;
			await upsertAccount(userId, trimmed, newLabel);
			existingSet.add(trimmed);
			results.push({ success: true, username: user.username });
		} catch (err: any) {
			results.push({ success: false, error: err?.message || 'Invalid token' });
		}
		await new Promise((r) => setTimeout(r, 400));
	}

	const accounts = (await listAccounts(userId)).map(toPublicAccount);
	return { accounts, results };
}

async function emitLiveBalance(rt: UserRuntime, bot: HieuTool, accountId: number): Promise<number | null> {
	try {
		const bal = await bot.getBalance();
		sendSSE(rt, 'orb-update', { balance: bal.balance, accountId });
		return bal.balance;
	} catch {
		return null;
	}
}

function reportClaimOutcome(
	rt: UserRuntime,
	q: Quest,
	accountId: number,
	outcome: ClaimRewardOutcome | null,
	index?: number
) {
	if (!outcome) {
		broadcastLog(rt, `✔ Completed: ${q.name}`, 'info');
		sendSSE(rt, 'quest-state', { questId: q.id, index, state: 'done', accountId });
		return;
	}
	if (outcome.ok) {
		broadcastLog(rt, `★ Completed & Claimed: ${q.name}`, 'success');
		sendSSE(rt, 'quest-state', { questId: q.id, index, state: 'claimed', accountId });
	} else if (outcome.status === 'captcha_required') {
		broadcastLog(
			rt,
			`⚠ ${q.name}: Discord yêu cầu CAPTCHA nhưng chưa giải được — kiểm tra NoneCap key hoặc nhận quà thủ công trong ứng dụng Discord.`,
			'warn'
		);
		sendSSE(rt, 'quest-state', { questId: q.id, index, state: 'captcha_required', accountId });
	} else if (!q.isCompleted()) {
		broadcastLog(rt, `✖ Chưa hoàn thành ${q.name}: ${outcome.error || 'Unknown error'}`, 'error');
		sendSSE(rt, 'quest-state', { questId: q.id, index, state: 'failed', accountId });
	} else {
		broadcastLog(
			rt,
			`⚠ Đã xong ${q.name} nhưng chưa nhận được quà (${outcome.status}): ${outcome.error || 'Unknown error'}`,
			'warn'
		);
		sendSSE(rt, 'quest-state', { questId: q.id, index, state: 'claim_failed', accountId });
	}
}

async function runFarmingForAccount(
	rt: UserRuntime,
	account: AccountEntry,
	mode: 'sequential' | 'parallel',
	targetQuestId?: string
) {
	const bot = new HieuTool(account.token);
	rt.activeAccountIds.add(account.id);
	try {
		const user = (await bot.rest.get('/users/@me')) as any;
		broadcastLog(rt, `Connected as ${user.username} (ID: ${user.id})`, 'success');
		if (!user.verified) {
			broadcastLog(rt, `⚠ Tài khoản ${user.username} chưa xác minh email.`, 'warn');
		}

		let initialOrbs = 0;
		try {
			const bal = await bot.getBalance();
			initialOrbs = bal.balance;
			sendSSE(rt, 'orb-update', { balance: initialOrbs, accountId: account.id });
		} catch {}

		const store = await bot.loadQuests();

		if (!targetQuestId) {
			const claimable = store.claimable();
			if (claimable.length > 0) {
				broadcastLog(rt, `Found ${claimable.length} completed unclaimed quest(s)...`, 'info');
				for (const cq of claimable) {
					if (!rt.isRunning) break;
					sendSSE(rt, 'quest-state', { questId: cq.id, state: 'claiming', accountId: account.id });
					const outcome = await store.grabReward(cq.id);
					reportClaimOutcome(rt, cq, account.id, outcome);
					if (outcome.ok) await emitLiveBalance(rt, bot, account.id);
				}
			}
		}

		let pending = store.pending();
		if (pending.length === 0) {
			pending = store
				.all()
				.filter(
					(q) =>
						!q.isClaimed() &&
						!q.isExpired() &&
						(q.isCompleted() || isSupportedTaskType(q.detectTaskType()))
				);
		}
		if (targetQuestId) {
			pending = store
				.all()
				.filter(
					(q) =>
						q.id === targetQuestId &&
						!q.isClaimed() &&
						(q.isCompleted() || isSupportedTaskType(q.detectTaskType()))
				);
		}

		broadcastLog(rt, `Found ${pending.length} pending quests for ${user.username}`, 'info');
		if (pending.length === 0) return;

		const liveQuests = pending.map((q, idx) => ({
			id: q.id,
			name: q.name,
			reward: q.getRewardLabel(),
			target: q.getTarget(),
			remaining: q.getRemaining(),
			taskType: q.detectTaskType(),
			state: mode === 'parallel' || idx === 0 ? 'working' : 'waiting',
		}));
		sendSSE(rt, 'quests-start', { quests: liveQuests, mode, accountId: account.id });

		const runOne = async (q: Quest, i: number) => {
			sendSSE(rt, 'quest-state', { questId: q.id, index: i, state: 'working', accountId: account.id });
			const claimOutcome = await store.execute(
				q,
				(progress, target) => {
					sendSSE(rt, 'quest-progress', {
						questId: q.id,
						index: i,
						progress,
						target,
						remaining: Math.max(0, target - progress),
						accountId: account.id,
					});
				},
				(retryAfter, message) => {
					broadcastLog(rt, `⚠ [RATE LIMIT] ${message}`, 'warn');
					sendSSE(rt, 'rate-limit', { questId: q.id, index: i, retryAfter, message, accountId: account.id });
				},
				() => !rt.isRunning,
				() => {
					broadcastLog(rt, `⏳ Đang nhận quà: ${q.name}...`, 'info');
					sendSSE(rt, 'quest-state', { questId: q.id, index: i, state: 'claiming', accountId: account.id });
				}
			);
			reportClaimOutcome(rt, q, account.id, claimOutcome, i);
			if (claimOutcome?.ok) await emitLiveBalance(rt, bot, account.id);
		};

		if (mode === 'sequential') {
			for (let i = 0; i < pending.length; i++) {
				if (!rt.isRunning) break;
				try {
					await runOne(pending[i], i);
				} catch (err: any) {
					broadcastLog(rt, `✖ Failed ${pending[i].name}: ${err?.message || 'Error'}`, 'error');
					sendSSE(rt, 'quest-state', { questId: pending[i].id, index: i, state: 'failed', accountId: account.id });
				}
			}
		} else {
			await Promise.allSettled(
				pending.map((q, i) =>
					runOne(q, i).catch((err: any) => {
						broadcastLog(rt, `✖ Failed ${q.name}: ${err?.message || 'Error'}`, 'error');
						sendSSE(rt, 'quest-state', { questId: q.id, index: i, state: 'failed', accountId: account.id });
					})
				)
			);
		}

		try {
			const finalBal = await bot.getBalance();
			const gained = finalBal.balance - initialOrbs;
			broadcastLog(rt, `🎉 Done for ${user.username}! Orbs: ${finalBal.balance} (+${gained})`, 'success');
			sendSSE(rt, 'orb-update', { balance: finalBal.balance, gained, accountId: account.id });
		} catch {}
	} catch (err: any) {
		broadcastLog(rt, `Execution error: ${err?.message || err}`, 'error');
		throw err;
	} finally {
		rt.activeAccountIds.delete(account.id);
	}
}

async function runSingleQuest(rt: UserRuntime, account: AccountEntry, questId: string) {
	const runKey = `${account.id}:${questId}`;
	if (rt.runningSingleQuests.has(runKey)) {
		throw new HttpError(409, 'Nhiệm vụ này đang chạy rồi!');
	}
	rt.runningSingleQuests.add(runKey);
	rt.activeAccountIds.add(account.id);
	rt.singleRunAborted = false;
	sendSSE(rt, 'status', { isRunning: true });
	const bot = getOrCreateBot(rt, account);

	try {
		const store = await bot.loadQuests();
		const q = store.find(questId);
		if (!q || q.isClaimed()) {
			broadcastLog(rt, `⚠ Quest ${questId} không tồn tại hoặc đã claim!`, 'warn');
			return;
		}
		if (!q.isCompleted() && !isSupportedTaskType(q.detectTaskType())) {
			broadcastLog(
				rt,
				`⚠ Bỏ qua quest ${q.name}: loại ${q.detectTaskType() || 'UNKNOWN'} không hỗ trợ auto`,
				'warn'
			);
			return;
		}
		broadcastLog(rt, `🚀 Bắt đầu chạy quest lẻ: ${q.name}...`, 'info');
		sendSSE(rt, 'quest-state', { questId: q.id, state: 'working', accountId: account.id });

		const outcome = await store.execute(
			q,
			(progress, target) => {
				sendSSE(rt, 'quest-progress', {
					questId: q.id,
					progress,
					target,
					remaining: Math.max(0, target - progress),
					accountId: account.id,
				});
			},
			(retryAfter, message) => {
				broadcastLog(rt, `⚠ [RATE LIMIT] ${message}`, 'warn');
				sendSSE(rt, 'rate-limit', { questId: q.id, retryAfter, message, accountId: account.id });
			},
			() => rt.singleRunAborted,
			() => {
				broadcastLog(rt, `⏳ Đang nhận quà: ${q.name}...`, 'info');
				sendSSE(rt, 'quest-state', { questId: q.id, state: 'claiming', accountId: account.id });
			}
		);
		reportClaimOutcome(rt, q, account.id, outcome);

		try {
			const bal = await bot.getBalance();
			sendSSE(rt, 'orb-update', { balance: bal.balance, accountId: account.id });
		} catch {}
	} catch (err: any) {
		broadcastLog(rt, `✖ Lỗi chạy quest ${questId}: ${err?.message || err}`, 'error');
		sendSSE(rt, 'quest-state', { questId, state: 'failed', accountId: account.id });
	} finally {
		rt.runningSingleQuests.delete(runKey);
		const stillHasSingle = Array.from(rt.runningSingleQuests).some((k) => k.startsWith(`${account.id}:`));
		if (!stillHasSingle && !rt.isRunning) {
			rt.activeAccountIds.delete(account.id);
		}
		if (!rt.isRunning && rt.runningSingleQuests.size === 0) {
			clearRunningLiveStates(rt);
			sendSSE(rt, 'status', { isRunning: false });
		}
	}
}

async function runFarmingAll(
	rt: UserRuntime,
	mode: 'sequential' | 'parallel',
	targetAccountId?: number,
	targetQuestId?: string
) {
	if (rt.isRunning) throw new HttpError(409, 'Farming is already running!');
	rt.isRunning = true;
	sendSSE(rt, 'status', { isRunning: true });

	const accounts = await listAccounts(rt.userId);
	if (accounts.length === 0) {
		broadcastLog(rt, '⚠ Bạn chưa thêm tài khoản Discord nào!', 'warn');
		rt.isRunning = false;
		sendSSE(rt, 'status', { isRunning: false });
		return;
	}

	const filtered = targetAccountId ? accounts.filter((a) => a.id === targetAccountId) : accounts;
	if (filtered.length === 0) {
		broadcastLog(rt, '⚠ Không tìm thấy tài khoản đích!', 'warn');
		rt.isRunning = false;
		sendSSE(rt, 'status', { isRunning: false });
		return;
	}

	broadcastLog(rt, `🚀 Bắt đầu chạy ${filtered.length} tài khoản ở chế độ [${mode.toUpperCase()}]...`, 'info');
	try {
		for (let i = 0; i < filtered.length; i++) {
			if (!rt.isRunning) break;
			const acc = filtered[i];
			broadcastLog(rt, `>>> Account [${i + 1}/${filtered.length}]: ${acc.label} <<<`, 'info');
			try {
				await runFarmingForAccount(rt, acc, mode, targetQuestId);
			} catch (err: any) {
				broadcastLog(rt, `Error processing account ${acc.label}: ${err?.message || err}`, 'error');
			}
		}
	} finally {
		rt.isRunning = false;
		clearRunningLiveStates(rt);
		broadcastLog(rt, '✨ Hoàn tất phiên chạy.', 'success');
		sendSSE(rt, 'status', { isRunning: false });
	}
}

const server = http.createServer(async (req, res) => {
	applySecurityHeaders(req, res);

	const parsedUrl = new URL(req.url || '/', `http://localhost:${PORT}`);
	const pathname = parsedUrl.pathname;

	if (req.method === 'OPTIONS') {
		res.writeHead(204);
		res.end();
		return;
	}

	if (req.method === 'POST' && !isSameOriginAllowed(req)) {
		sendJson(res, 403, { success: false, error: 'Cross-origin request bị từ chối' });
		return;
	}

	const isHealthPath =
		pathname === '/health' ||
		pathname === '/heal' ||
		pathname === '/api/health' ||
		pathname === '/api/heal';

	if (isHealthPath && (req.method === 'GET' || req.method === 'HEAD')) {
		res.setHeader('Cache-Control', 'no-store');
		if (req.method === 'HEAD') {
			res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
			res.end();
			return;
		}
		const db = await checkDbHealth();
		const activeUsers = Array.from(userRuntimes.values()).filter(
			(r) => r.isRunning || r.runningSingleQuests.size > 0
		).length;
		sendJson(res, 200, {
			ok: true,
			status: 'alive',
			service: 'piupiu-quest-web',
			activeRunningUsers: activeUsers,
			db: { configured: db.configured, connected: db.connected },
			uptimeSec: Math.floor(process.uptime()),
			timestamp: new Date().toISOString(),
		});
		return;
	}

	if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
		fs.readFile(PUBLIC_INDEX_PATH, (err, content) => {
			if (err) {
				res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
				res.end('UI not found');
				return;
			}
			res.writeHead(200, {
				'Content-Type': 'text/html; charset=utf-8',
				'Cache-Control': 'no-store, no-cache, must-revalidate',
			});
			res.end(content);
		});
		return;
	}

	if (req.method === 'GET' && pathname === '/app.js') {
		fs.readFile(PUBLIC_APP_JS_PATH, (err, content) => {
			if (err) {
				res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
				res.end('Not Found');
				return;
			}
			res.writeHead(200, {
				'Content-Type': 'application/javascript; charset=utf-8',
				'Cache-Control': 'no-store, no-cache, must-revalidate',
			});
			res.end(content);
		});
		return;
	}

	if (req.method === 'GET' && pathname === '/api/web-auth/status') {
		const user = await resolveRequestUser(req).catch(() => null);
		sendJson(res, 200, {
			authRequired: true,
			authenticated: Boolean(user),
			user: user ? { id: user.id, username: user.username, role: user.role } : null,
		});
		return;
	}

	if (req.method === 'POST' && pathname === '/api/web-auth/login') {
		try {
			if (!isDbConfigured()) {
				sendJson(res, 503, { success: false, error: 'Chưa cấu hình DATABASE_URL (Supabase PostgreSQL)' });
				return;
			}
			const { username, password } = await readJsonBody(req);
			const normUser = normalizeUsername(String(username || ''));
			const passStr = String(password || '');
			if (!normUser || !passStr) {
				sendJson(res, 400, { success: false, error: 'Vui lòng nhập đầy đủ Tên đăng nhập và Mật khẩu' });
				return;
			}

			const ip = getTrustedClientIp(req);
			const ipUserKey = `${ip}:${normUser}`;
			const rlIp = checkThrottleMap(loginAttemptsByIpUser, ipUserKey, LOGIN_MAX_PER_IP_USER);
			const rlUser = checkThrottleMap(loginAttemptsByUser, normUser, LOGIN_MAX_PER_USER);
			if (!rlIp.allowed || !rlUser.allowed) {
				const retry = Math.max(rlIp.retryAfterSec || 0, rlUser.retryAfterSec || 0);
				sendJson(res, 429, {
					success: false,
					error: `Thử sai quá nhiều lần. Vui lòng thử lại sau ${Math.ceil(Math.max(retry, 60) / 60)} phút`,
				});
				return;
			}

			const found = await findUserByUsername(normUser);
			// Luôn chạy scrypt dù user không tồn tại để chống timing enumeration.
			const passOk = verifyPassword(passStr, found ? found.passwordHash : DUMMY_PASSWORD_HASH);
			if (!found || !passOk) {
				bumpThrottleMap(loginAttemptsByIpUser, ipUserKey);
				bumpThrottleMap(loginAttemptsByUser, normUser);
				sendJson(res, 401, { success: false, error: 'Sai tên đăng nhập hoặc mật khẩu' });
				return;
			}
			if (!found.isActive) {
				sendJson(res, 403, { success: false, error: 'Tài khoản này đã bị khóa bởi quản trị viên' });
				return;
			}

			loginAttemptsByIpUser.delete(ipUserKey);
			loginAttemptsByUser.delete(normUser);
			const rawSid = await createSession(found.id, ip, String(req.headers['user-agent'] || ''));
			setSessionCookie(res, req, rawSid);
			sendJson(res, 200, {
				success: true,
				user: { id: found.id, username: found.username, role: found.role },
			});
		} catch (err: any) {
			if (err instanceof HttpError) {
				sendJson(res, err.status, { success: false, error: err.message });
			} else {
				console.error('[Login Error]:', err?.message || err);
				sendJson(res, 500, { success: false, error: 'Lỗi đăng nhập, vui lòng thử lại' });
			}
		}
		return;
	}

	if (req.method === 'POST' && pathname === '/api/web-auth/logout') {
		const cookies = parseCookies(req.headers.cookie);
		await deleteSession(cookies[SESSION_COOKIE_NAME]).catch(() => {});
		setSessionCookie(res, req, null);
		sendJson(res, 200, { success: true });
		return;
	}

	if (req.method === 'POST' && pathname === '/api/admin/key-pool/import' && isValidIngestRequest(req)) {
		try {
			const body = await readJsonBody(req);
			const imported = await handleKeyPoolImport(body);
			sendJson(res, 200, { success: true, importedCount: imported.length, imported });
		} catch (err: any) {
			sendJson(res, err instanceof HttpError ? err.status : 400, { success: false, error: err?.message || 'Import failed' });
		}
		return;
	}

	const reqUser = await resolveRequestUser(req).catch(() => null);
	if (!reqUser) {
		sendJson(res, 401, { success: false, error: 'Chưa đăng nhập', authRequired: true });
		return;
	}

	const rt = await ensureUserRuntime(reqUser.id);

	if (pathname === '/api/events') {
		res.writeHead(200, {
			'Content-Type': 'text/event-stream',
			'Cache-Control': 'no-cache',
			Connection: 'keep-alive',
			'X-Accel-Buffering': 'no',
		});
		res.write(`data: ${JSON.stringify({ type: 'connected' })}\n\n`);
		res.write(`event: live-snapshot\ndata: ${JSON.stringify(getLiveRunSnapshot(rt))}\n\n`);
		rt.sseClients.push(res);
		const heartbeat = setInterval(() => {
			try {
				res.write(': ping\n\n');
			} catch {}
		}, 25_000);
		req.on('close', () => {
			clearInterval(heartbeat);
			rt.sseClients = rt.sseClients.filter((c) => c !== res);
		});
		return;
	}

	await runWithEngineContext(rt.engineCtx, async () => {
		try {
			// --- ADMIN USER MANAGEMENT ROUTES ---
			if (pathname.startsWith('/api/admin/')) {
				if (reqUser.role !== 'admin') {
					throw new HttpError(403, 'Chỉ quản trị viên mới có quyền thao tác mục này');
				}
				if (req.method === 'GET' && pathname === '/api/admin/users') {
					const users = await listUsers();
					sendJson(res, 200, { success: true, users });
					return;
				}
				if (req.method === 'POST' && pathname === '/api/admin/users') {
					const { username, password, role } = await readJsonBody(req);
					const created = await createUser(String(username || ''), String(password || ''), role === 'admin' ? 'admin' : 'user');
					const users = await listUsers();
					sendJson(res, 200, { success: true, user: created, users });
					return;
				}
				if (req.method === 'POST' && pathname === '/api/admin/users/toggle') {
					const { id, isActive } = await readJsonBody(req);
					const targetId = Number(id);
					if (!Number.isInteger(targetId)) throw new HttpError(400, 'User ID không hợp lệ');
					if (targetId === reqUser.id && !isActive) throw new HttpError(400, 'Không thể tự khóa chính mình');
					await setUserActive(targetId, Boolean(isActive));
					const users = await listUsers();
					sendJson(res, 200, { success: true, users });
					return;
				}
				if (req.method === 'POST' && pathname === '/api/admin/users/reset-password') {
					const { id, password } = await readJsonBody(req);
					const targetId = Number(id);
					if (!Number.isInteger(targetId)) throw new HttpError(400, 'User ID không hợp lệ');
					await updateUserPassword(targetId, String(password || ''));
					sendJson(res, 200, { success: true });
					return;
				}
				if (req.method === 'POST' && pathname === '/api/admin/users/delete') {
					const { id } = await readJsonBody(req);
					const targetId = Number(id);
					if (!Number.isInteger(targetId)) throw new HttpError(400, 'User ID không hợp lệ');
					if (targetId === reqUser.id) throw new HttpError(400, 'Không thể tự xóa chính mình');
					const targetRt = userRuntimes.get(targetId);
					if (targetRt) {
						targetRt.isRunning = false;
						targetRt.singleRunAborted = true;
						userRuntimes.delete(targetId);
					}
					await deleteUser(targetId);
					const users = await listUsers();
					sendJson(res, 200, { success: true, users });
					return;
				}

				// --- ADMIN KEY POOL ROUTES ---
				if (req.method === 'GET' && pathname === '/api/admin/key-pool') {
					const items = await listKeyPool();
					sendJson(res, 200, {
						success: true,
						summary: buildPoolSummary(items),
						keys: items.map(publicKeyPoolItem),
					});
					return;
				}
				if (req.method === 'POST' && pathname === '/api/admin/key-pool/import') {
					const body = await readJsonBody(req);
					const imported = await handleKeyPoolImport(body);
					const items = await listKeyPool();
					sendJson(res, 200, {
						success: true,
						importedCount: imported.length,
						summary: buildPoolSummary(items),
						keys: items.map(publicKeyPoolItem),
					});
					return;
				}
				if (req.method === 'POST' && pathname === '/api/admin/key-pool/check-all') {
					const items = await listKeyPool();
					for (const item of items) {
						const check = await checkNonecapKey(item.apiKey);
						await upsertKeyPoolItem({
							apiKey: item.apiKey,
							email: check.email ?? item.email,
							status: check.status,
							creditsBalance: check.creditsBalance ?? item.creditsBalance,
							planName: check.planName ?? item.planName,
							dailySolves: check.dailySolves ?? item.dailySolves,
							remainingToday: check.remainingToday ?? item.remainingToday,
							lastError: check.ok ? null : check.error ?? null,
						});
					}
					const updated = await listKeyPool();
					sendJson(res, 200, {
						success: true,
						summary: buildPoolSummary(updated),
						keys: updated.map(publicKeyPoolItem),
					});
					return;
				}
				if (req.method === 'POST' && pathname === '/api/admin/key-pool/assign') {
					const { keyId, userId } = await readJsonBody(req);
					const kId = Number(keyId);
					const uId = Number(userId);
					if (!Number.isInteger(kId) || !Number.isInteger(uId) || uId <= 0) {
						throw new HttpError(400, 'keyId hoặc userId không hợp lệ');
					}
					const prev = await getKeyPoolItem(kId);
					if (!prev) throw new HttpError(404, 'Không tìm thấy key trong kho');
					const assigned = await assignKeyPoolItem(kId, uId);
					if (assigned) {
						if (prev.assignedUserId && prev.assignedUserId !== uId) {
							await removePoolKeyFromUser(prev.assignedUserId, prev.apiKey);
						}
						await syncPoolKeysToUser(uId, [assigned]);
					}
					const items = await listKeyPool();
					sendJson(res, 200, {
						success: true,
						summary: buildPoolSummary(items),
						keys: items.map(publicKeyPoolItem),
					});
					return;
				}
				if (req.method === 'POST' && pathname === '/api/admin/key-pool/assign-bulk') {
					const { userId, count } = await readJsonBody(req);
					const uId = Number(userId);
					const cnt = Number(count);
					if (!Number.isInteger(uId) || uId <= 0 || !Number.isInteger(cnt) || cnt <= 0) {
						throw new HttpError(400, 'userId hoặc số lượng không hợp lệ');
					}
					const picked = await assignKeyPoolBulk(uId, cnt);
					if (picked.length === 0) {
						throw new HttpError(400, 'Không còn key active nào chưa cấp trong kho');
					}
					await syncPoolKeysToUser(uId, picked);
					const items = await listKeyPool();
					sendJson(res, 200, {
						success: true,
						assignedCount: picked.length,
						summary: buildPoolSummary(items),
						keys: items.map(publicKeyPoolItem),
					});
					return;
				}
				if (req.method === 'POST' && pathname === '/api/admin/key-pool/revoke') {
					const { keyId } = await readJsonBody(req);
					const kId = Number(keyId);
					if (!Number.isInteger(kId)) throw new HttpError(400, 'keyId không hợp lệ');
					const prev = await revokeKeyPoolItem(kId);
					if (prev?.assignedUserId) {
						await removePoolKeyFromUser(prev.assignedUserId, prev.apiKey);
					}
					const items = await listKeyPool();
					sendJson(res, 200, {
						success: true,
						summary: buildPoolSummary(items),
						keys: items.map(publicKeyPoolItem),
					});
					return;
				}
				if (req.method === 'POST' && pathname === '/api/admin/key-pool/delete') {
					const { keyId } = await readJsonBody(req);
					const kId = Number(keyId);
					if (!Number.isInteger(kId)) throw new HttpError(400, 'keyId không hợp lệ');
					const prev = await deleteKeyPoolItem(kId);
					if (prev?.assignedUserId) {
						await removePoolKeyFromUser(prev.assignedUserId, prev.apiKey);
					}
					const items = await listKeyPool();
					sendJson(res, 200, {
						success: true,
						summary: buildPoolSummary(items),
						keys: items.map(publicKeyPoolItem),
					});
					return;
				}
				if (req.method === 'POST' && pathname === '/api/admin/key-pool/purge-dead') {
					const deleted = await purgeDeadKeyPool();
					for (const d of deleted) {
						if (d.assignedUserId) {
							await removePoolKeyFromUser(d.assignedUserId, d.apiKey);
						}
					}
					const items = await listKeyPool();
					sendJson(res, 200, {
						success: true,
						purgedCount: deleted.length,
						summary: buildPoolSummary(items),
						keys: items.map(publicKeyPoolItem),
					});
					return;
				}
			}

			if (req.method === 'GET' && pathname === '/api/config') {
				const accounts = (await listAccounts(reqUser.id)).map(toPublicAccount);
				const liveState = getLiveRunSnapshot(rt);
				sendJson(res, 200, {
					user: { id: reqUser.id, username: reqUser.username, role: reqUser.role },
					isRunning: liveState.isRunning,
					liveState,
					accounts,
					proxy: maskProxyUrl(getProxy()),
					dbConfigured: isDbConfigured(),
					nonecap: nonecapPublicState(rt),
				});
				return;
			}

			if (req.method === 'POST' && pathname === '/api/proxy') {
				const { proxy } = await readJsonBody(req);
				const validated = await validateProxyUrlForSsrf(proxy);
				const applied = setProxy(validated);
				await setSetting(userProxySettingKey(reqUser.id), applied);
				const masked = maskProxyUrl(applied);
				sendSSE(rt, 'proxy-update', { proxy: masked });
				sendJson(res, 200, { success: true, proxy: masked });
				return;
			}

			if (req.method === 'GET' && pathname === '/api/proxy/ip') {
				const currentProxy = getProxy();
				if (!currentProxy) {
					sendJson(res, 200, { success: true, direct: true, country: null, countryCode: null, proxy: null });
					return;
				}
				try {
					const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
					let country: string | null = null;
					let countryCode: string | null = null;
					let lastErr: any = null;

					// Ưu tiên Cloudflare /cdn-cgi/trace: nhanh, không giới hạn rate-limit, chỉ trả mã quốc gia loc=XX.
					try {
						const r1 = await fetchWithProxyTransport(
							'https://www.cloudflare.com/cdn-cgi/trace',
							{ method: 'GET', signal: AbortSignal.timeout(10_000) } as any,
							currentProxy
						);
						const txt = await r1.text();
						const m = txt.match(/^loc=([A-Z]{2})$/m);
						if (m?.[1]) {
							countryCode = m[1];
							country = regionNames.of(countryCode) || countryCode;
						}
					} catch (e: any) {
						lastErr = e;
					}

					if (!countryCode) {
						try {
							const r2 = await fetchWithProxyTransport(
								'https://ipwho.is/',
								{ method: 'GET', signal: AbortSignal.timeout(10_000) } as any,
								currentProxy
							);
							const d2 = (await r2.json()) as { country?: string; country_code?: string };
							if (d2?.country_code || d2?.country) {
								countryCode = d2.country_code || null;
								country = d2.country || (countryCode ? regionNames.of(countryCode) || countryCode : null);
							}
						} catch (e: any) {
							lastErr = e;
						}
					}

					if (!country && !countryCode) {
						throw lastErr || new Error('Không xác định được quốc gia của proxy');
					}
					sendJson(res, 200, {
						success: true,
						direct: false,
						country,
						countryCode,
						proxy: maskProxyUrl(currentProxy),
					});
				} catch (err: any) {
					console.warn(`[Proxy/Region][u:${reqUser.id}]:`, err?.message || err);
					sendJson(res, 200, {
						success: false,
						direct: false,
						error: err?.message || 'Proxy connection failed',
						proxy: maskProxyUrl(currentProxy),
					});
				}
				return;
			}

			if (req.method === 'GET' && pathname === '/api/nonecap-keys') {
				sendJson(res, 200, { success: true, ...nonecapPublicState(rt) });
				return;
			}

			if (req.method === 'POST' && pathname === '/api/nonecap-keys') {
				const body = await readJsonBody(req);
				const rawList: string[] = Array.isArray(body?.keys)
					? body.keys.map((k: any) => String(k))
					: String(body?.keys ?? '')
							.split(/[\n\r,;\s]+/)
							.map((k) => k.trim());
				const keyList = Array.from(new Set(rawList.map((k) => k.trim()).filter(Boolean)));
				if (keyList.length > MAX_NONECAP_KEYS_PER_BATCH) {
					throw new HttpError(400, `Tối đa ${MAX_NONECAP_KEYS_PER_BATCH} NoneCap key mỗi lần lưu`);
				}

				const existing = new Map(getNonecapKeyPool().map((e) => [e.key, e]));
				const entries: NonecapKeyEntry[] = [];
				const results: Array<{ maskedKey: string; ok: boolean; status: string; error?: string }> = [];

				for (const key of keyList) {
					const prev = existing.get(key);
					const check = await checkNonecapKey(key);
					entries.push({
						key,
						status: check.status,
						usedCount: prev?.usedCount ?? 0,
						creditsBalance: check.creditsBalance,
						planName: check.planName,
						dailySolves: check.dailySolves,
						remainingToday: check.remainingToday,
						email: check.email,
						lastError: check.ok ? null : check.error ?? null,
						updatedAt: new Date().toISOString(),
					});
					results.push({
						maskedKey: maskNonecapKey(key),
						ok: check.ok,
						status: check.status,
						error: check.error,
					});
				}

				await persistUserNonecapKeys(rt, entries);
				const state = nonecapPublicState(rt);
				sendSSE(rt, 'nonecap-update', state);
				broadcastLog(rt, `[NoneCap] Đã lưu ${entries.length} key (${state.activeCount} active)`, 'info');
				sendJson(res, 200, { success: true, results, ...state });
				return;
			}

			if (req.method === 'POST' && pathname === '/api/nonecap-keys/check-all') {
				const entries = getNonecapKeyPool();
				for (const entry of entries) {
					const check = await checkNonecapKey(entry.key);
					if (check.ok) {
						entry.status = 'active';
						entry.lastError = null;
					} else if (check.status !== 'active') {
						entry.status = check.status;
						entry.lastError = check.error ?? null;
					}
					entry.creditsBalance = check.creditsBalance ?? entry.creditsBalance ?? null;
					entry.planName = check.planName ?? entry.planName ?? null;
					entry.dailySolves = check.dailySolves ?? entry.dailySolves ?? null;
					entry.remainingToday = check.remainingToday ?? entry.remainingToday ?? null;
					entry.email = check.email ?? entry.email ?? null;
					entry.updatedAt = new Date().toISOString();
				}
				await persistUserNonecapKeys(rt, entries);
				const state = nonecapPublicState(rt);
				sendSSE(rt, 'nonecap-update', state);
				sendJson(res, 200, { success: true, ...state });
				return;
			}

			if (req.method === 'POST' && pathname === '/api/nonecap-keys/delete') {
				const { index } = await readJsonBody(req);
				const entries = getNonecapKeyPool();
				const idx = Number(index);
				if (!Number.isInteger(idx) || idx < 0 || idx >= entries.length) {
					throw new HttpError(400, 'Key index không hợp lệ');
				}
				const [removed] = entries.splice(idx, 1);
				await persistUserNonecapKeys(rt, entries);
				if (removed?.key) await unassignKeyIfOwned(reqUser.id, removed.key);
				const state = nonecapPublicState(rt);
				sendSSE(rt, 'nonecap-update', state);
				broadcastLog(rt, `[NoneCap] Đã xóa key ${maskNonecapKey(removed?.key || '')}`, 'info');
				sendJson(res, 200, { success: true, ...state });
				return;
			}

			if (req.method === 'POST' && pathname === '/api/auth/login') {
				const { login, password, label } = await readJsonBody(req);
				if (!login || !password) throw new HttpError(400, 'Vui lòng nhập đầy đủ Email/SĐT và Mật khẩu');
				const resLogin = await loginDiscordAccount(String(login), String(password));
				if (resLogin.ok && resLogin.token) {
					const { accounts, results } = await verifyAndAddTokens(reqUser.id, [resLogin.token], label, true);
					sendJson(res, 200, { success: true, accounts, results });
					return;
				}
				if (resLogin.status === 'mfa_required') {
					sendJson(res, 200, {
						success: false,
						mfaRequired: true,
						ticket: resLogin.ticket,
						totp: resLogin.totp,
						sms: resLogin.sms,
						backup: resLogin.backup,
						loginInstanceId: resLogin.loginInstanceId,
					});
					return;
				}
				sendJson(res, 400, {
					success: false,
					status: resLogin.status,
					error: resLogin.error || 'Đăng nhập thất bại',
				});
				return;
			}

			if (req.method === 'POST' && pathname === '/api/auth/mfa/sms/send') {
				const { ticket } = await readJsonBody(req);
				if (!ticket) throw new HttpError(400, 'Thiếu ticket 2FA');
				const resSms = await sendDiscordMfaSms(String(ticket));
				if (resSms.ok) {
					sendJson(res, 200, { success: true, phone: resSms.phone || null });
					return;
				}
				sendJson(res, 400, { success: false, error: resSms.error || 'Không gửi được SMS' });
				return;
			}

			if (req.method === 'POST' && pathname === '/api/auth/mfa') {
				const { code, ticket, mfaType, loginInstanceId, label } = await readJsonBody(req);
				if (!code || !ticket) throw new HttpError(400, 'Thiếu mã 2FA hoặc ticket');
				const resMfa = await submitDiscordMfa({
					code: String(code),
					ticket: String(ticket),
					mfaType: mfaType || 'totp',
					loginInstanceId: loginInstanceId ?? null,
				});
				if (resMfa.ok && resMfa.token) {
					const { accounts, results } = await verifyAndAddTokens(reqUser.id, [resMfa.token], label, true);
					sendJson(res, 200, { success: true, accounts, results });
					return;
				}
				sendJson(res, 400, { success: false, error: resMfa.error || 'Mã 2FA không đúng' });
				return;
			}

			if (req.method === 'GET' && pathname === '/api/accounts') {
				const accounts = (await listAccounts(reqUser.id)).map(toPublicAccount);
				sendJson(res, 200, { success: true, accounts });
				return;
			}

			if (req.method === 'POST' && pathname === '/api/accounts/add') {
				const { token, label, verify } = await readJsonBody(req);
				if (!token) throw new HttpError(400, 'Token is required');
				const tokenList = Array.isArray(token)
					? token.map((t) => String(t).trim()).filter(Boolean)
					: String(token)
							.split(/[\n\r,;\s]+/)
							.map((t) => t.trim())
							.filter(Boolean);
				if (tokenList.length === 0) throw new HttpError(400, 'Không tìm thấy token hợp lệ');
				if (tokenList.length > MAX_TOKENS_PER_BATCH) {
					throw new HttpError(400, `Tối đa ${MAX_TOKENS_PER_BATCH} Discord token mỗi lần thêm`);
				}
				const { accounts, results } = await verifyAndAddTokens(reqUser.id, tokenList, label, verify !== false);
				sendJson(res, 200, { success: true, accounts, results });
				return;
			}

			if (req.method === 'POST' && pathname === '/api/accounts/delete') {
				const { accountId } = await readJsonBody(req);
				const owned = await requireOwnedAccount(reqUser.id, accountId);
				await deleteAccountById(reqUser.id, owned.id);
				rt.botPoolByAccountId.delete(owned.id);
				const accounts = (await listAccounts(reqUser.id)).map(toPublicAccount);
				sendJson(res, 200, { success: true, accounts });
				return;
			}

			if (req.method === 'POST' && pathname === '/api/account-info') {
				const { accountId } = await readJsonBody(req);
				const owned = await requireOwnedAccount(reqUser.id, accountId);
				const data = await fetchAccountDetails(owned.token);
				sendJson(res, 200, { success: true, data });
				return;
			}

			if (req.method === 'POST' && pathname === '/api/claim-quest') {
				const { accountId, questId } = await readJsonBody(req);
				if (!questId) throw new HttpError(400, 'accountId and questId are required');
				const owned = await requireOwnedAccount(reqUser.id, accountId);
				const bot = new HieuTool(owned.token);
				const store = await bot.loadQuests();
				const quest = store.find(String(questId));
				if (!quest) throw new HttpError(404, `Quest ${questId} not found`);
				const outcome = await store.grabReward(String(questId));
				const balance = outcome.ok ? await emitLiveBalance(rt, bot, owned.id) : null;
				sendJson(res, 200, { success: outcome.ok, outcome, balance });
				return;
			}

			if (req.method === 'POST' && pathname === '/api/run') {
				const { mode, targetAccountId, targetQuestId } = await readJsonBody(req);
				if (targetQuestId) {
					const owned = await requireOwnedAccount(reqUser.id, targetAccountId);
					const runKey = `${owned.id}:${targetQuestId}`;
					if (rt.runningSingleQuests.has(runKey)) {
						sendJson(res, 409, { success: false, error: 'Nhiệm vụ này đang chạy rồi!' });
						return;
					}
					runWithEngineContext(rt.engineCtx, () =>
						runSingleQuest(rt, owned, String(targetQuestId)).catch((err) =>
							console.error(`[runSingleQuest Error][u:${reqUser.id}]:`, err?.message || err)
						)
					);
					sendJson(res, 200, { success: true, message: 'Single quest started' });
					return;
				}
				if (rt.isRunning) {
					sendJson(res, 409, { success: false, error: 'Farming is already running!' });
					return;
				}
				const ownedTarget =
					targetAccountId !== undefined && targetAccountId !== null && targetAccountId !== ''
						? (await requireOwnedAccount(reqUser.id, targetAccountId)).id
						: undefined;
				runWithEngineContext(rt.engineCtx, () =>
					runFarmingAll(
						rt,
						mode === 'sequential' ? 'sequential' : 'parallel',
						ownedTarget,
						targetQuestId
					).catch((err) =>
						console.error(`[runFarmingAll Error][u:${reqUser.id}]:`, err?.message || err)
					)
				);
				sendJson(res, 200, { success: true, message: 'Farming started' });
				return;
			}

			if (req.method === 'POST' && pathname === '/api/stop') {
				rt.isRunning = false;
				rt.singleRunAborted = true;
				clearRunningLiveStates(rt);
				broadcastLog(rt, '⛔ Farming stopped by user', 'warn');
				sendSSE(rt, 'status', { isRunning: false });
				sendJson(res, 200, { success: true });
				return;
			}

			res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
			res.end('Not Found');
		} catch (err: any) {
			if (err instanceof HttpError) {
				sendJson(res, err.status, { success: false, error: err.message });
			} else {
				const msg = String(err?.message || '');
				// Chỉ trả trực tiếp các lỗi validation quen thuộc từ db.ts (username/mật khẩu), ẩn lỗi nội bộ SQL.
				const isSafeValidation =
					msg.startsWith('Username ') || msg.startsWith('Mật khẩu ');
				if (!isSafeValidation) {
					console.error(`[API Error][${pathname}]:`, err?.message || err);
				}
				sendJson(res, isSafeValidation ? 400 : 500, {
					success: false,
					error: isSafeValidation ? msg : 'Yêu cầu thất bại, vui lòng thử lại',
				});
			}
		}
	});
});

async function bootstrap() {
	try {
		await initDb();
	} catch (err: any) {
		console.error('[Bootstrap DB Warning]:', err?.message || err);
	}

	server.listen(PORT, HOST, () => {
		console.log(`🌐 PIU~PIU Multi-User Web Server listening on http://${HOST}:${PORT}`);
	});
}

const shutdown = async () => {
	console.log('\nShutting down gracefully...');
	server.close();
	await closeDb();
	process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

bootstrap();
