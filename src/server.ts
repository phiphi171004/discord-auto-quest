import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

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
	userOwnsToken,
	upsertAccount,
	deleteAccount,
	getSetting,
	setSetting,
	closeDb,
} from './db';

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const PUBLIC_INDEX_PATH = path.resolve(__dirname, '..', 'public', 'index.html');
const SESSION_COOKIE_NAME = 'piupiu_sid';
const SESSION_MAX_AGE_SEC = 30 * 24 * 60 * 60;
const MAX_RECENT_LOGS = 80;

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
	botPoolByToken: Map<string, HieuTool>;
	activeAccountTokens: Set<string>;
	liveQuestStates: Map<string, Map<string, LiveQuestState>>;
	recentLogs: { message: string; type: string; timestamp: string }[];
	sseClients: http.ServerResponse[];
	engineCtx: EngineUserContext;
}

const userRuntimes = new Map<number, UserRuntime>();

// shortcut: in-memory login throttle resets on restart and is per-instance; move to Redis/DB if horizontally scaled
const loginAttempts = new Map<string, { count: number; resetAt: number }>();
const LOGIN_MAX_ATTEMPTS = 8;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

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
		botPoolByToken: new Map(),
		activeAccountTokens: new Set(),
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

function getOrCreateBot(rt: UserRuntime, token: string): HieuTool {
	const key = token.trim();
	let bot = rt.botPoolByToken.get(key);
	if (!bot) {
		bot = new HieuTool(key);
		rt.botPoolByToken.set(key, bot);
	}
	return bot;
}

function recordLiveQuestState(rt: UserRuntime, token: string, questId: string, patch: LiveQuestState) {
	if (!token || !questId) return;
	let byQuest = rt.liveQuestStates.get(token);
	if (!byQuest) {
		byQuest = new Map();
		rt.liveQuestStates.set(token, byQuest);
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
	rt.activeAccountTokens.clear();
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
	for (const [tok, byQuest] of rt.liveQuestStates.entries()) {
		if (byQuest.size === 0) continue;
		questStates[tok] = Object.fromEntries(byQuest.entries());
	}
	return {
		isRunning: rt.isRunning || rt.runningSingleQuests.size > 0,
		runningTokens: Array.from(rt.activeAccountTokens),
		questStates,
		recentLogs: rt.recentLogs,
	};
}

function sendSSE(rt: UserRuntime, event: string, data: unknown) {
	if (data && typeof data === 'object') {
		const d = data as any;
		if (event === 'quest-state' && d.token && d.questId) {
			recordLiveQuestState(rt, d.token, d.questId, { state: d.state });
		} else if (event === 'quest-progress' && d.token && d.questId) {
			recordLiveQuestState(rt, d.token, d.questId, { progress: d.progress, target: d.target });
		} else if (event === 'quests-start' && d.token && Array.isArray(d.quests)) {
			for (const q of d.quests) {
				if (q?.id) recordLiveQuestState(rt, d.token, q.id, { state: q.state, target: q.target });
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

function readJsonBody(req: http.IncomingMessage): Promise<any> {
	return new Promise((resolve, reject) => {
		let body = '';
		req.on('data', (chunk) => {
			body += chunk;
			if (body.length > 2 * 1024 * 1024) {
				req.destroy();
				reject(new Error('Body too large'));
			}
		});
		req.on('end', () => {
			if (!body.trim()) return resolve({});
			try {
				resolve(JSON.parse(body));
			} catch {
				reject(new Error('Invalid JSON'));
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
	const isHttps =
		String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https' ||
		Boolean((req.socket as any)?.encrypted);
	const parts = [
		`${SESSION_COOKIE_NAME}=${sid ? encodeURIComponent(sid) : ''}`,
		'HttpOnly',
		'Path=/',
		'SameSite=Lax',
		`Max-Age=${sid ? SESSION_MAX_AGE_SEC : 0}`,
	];
	if (isHttps) parts.push('Secure');
	res.setHeader('Set-Cookie', parts.join('; '));
}

function getClientIp(req: http.IncomingMessage): string {
	const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
	return fwd || req.socket.remoteAddress || 'unknown';
}

function checkLoginRateLimit(key: string): { allowed: boolean; retryAfterSec?: number } {
	const now = Date.now();
	const rec = loginAttempts.get(key);
	if (!rec || now >= rec.resetAt) return { allowed: true };
	if (rec.count >= LOGIN_MAX_ATTEMPTS) {
		return { allowed: false, retryAfterSec: Math.ceil((rec.resetAt - now) / 1000) };
	}
	return { allowed: true };
}

function recordLoginFailure(key: string) {
	const now = Date.now();
	const rec = loginAttempts.get(key);
	if (!rec || now >= rec.resetAt) {
		loginAttempts.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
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

async function requireOwnedToken(userId: number, rawToken: unknown): Promise<string> {
	const token = String(rawToken || '').trim();
	if (!token) throw new Error('Token is required');
	const owns = await userOwnsToken(userId, token);
	if (!owns) throw new Error('Token không thuộc tài khoản của bạn');
	return token;
}

async function fetchAccountDetails(token: string) {
	if (!token) throw new Error('No Token provided');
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
	const results: { token: string; success: boolean; error?: string; username?: string }[] = [];

	for (const rawToken of tokens) {
		const trimmed = rawToken.trim();
		if (!trimmed) continue;

		if (existingSet.has(trimmed)) {
			results.push({ token: trimmed, success: true, username: 'Already exists' });
			continue;
		}

		if (!verify) {
			const newLabel = label || `Account #${existingSet.size + 1}`;
			await upsertAccount(userId, trimmed, newLabel);
			existingSet.add(trimmed);
			results.push({ token: trimmed, success: true, username: newLabel });
			continue;
		}

		try {
			const bot = new HieuTool(trimmed);
			const user = (await bot.rest.get('/users/@me')) as any;
			const newLabel = label || user.global_name || user.username || `Account #${existingSet.size + 1}`;
			await upsertAccount(userId, trimmed, newLabel);
			existingSet.add(trimmed);
			results.push({ token: trimmed, success: true, username: user.username });
		} catch (err: any) {
			results.push({ token: trimmed, success: false, error: err?.message || 'Invalid token' });
		}
		await new Promise((r) => setTimeout(r, 400));
	}

	const accounts = await listAccounts(userId);
	return { accounts, results };
}

async function emitLiveBalance(rt: UserRuntime, bot: HieuTool, token: string): Promise<number | null> {
	try {
		const bal = await bot.getBalance();
		sendSSE(rt, 'orb-update', { balance: bal.balance, token });
		return bal.balance;
	} catch {
		return null;
	}
}

function reportClaimOutcome(
	rt: UserRuntime,
	q: Quest,
	token: string,
	outcome: ClaimRewardOutcome | null,
	index?: number
) {
	if (!outcome) {
		broadcastLog(rt, `✔ Completed: ${q.name}`, 'info');
		sendSSE(rt, 'quest-state', { questId: q.id, index, state: 'done', token });
		return;
	}
	if (outcome.ok) {
		broadcastLog(rt, `★ Completed & Claimed: ${q.name}`, 'success');
		sendSSE(rt, 'quest-state', { questId: q.id, index, state: 'claimed', token });
	} else if (outcome.status === 'captcha_required') {
		broadcastLog(
			rt,
			`⚠ ${q.name}: Discord yêu cầu CAPTCHA nhưng chưa giải được — kiểm tra NoneCap key hoặc nhận quà thủ công trong ứng dụng Discord.`,
			'warn'
		);
		sendSSE(rt, 'quest-state', { questId: q.id, index, state: 'captcha_required', token });
	} else if (!q.isCompleted()) {
		broadcastLog(rt, `✖ Chưa hoàn thành ${q.name}: ${outcome.error || 'Unknown error'}`, 'error');
		sendSSE(rt, 'quest-state', { questId: q.id, index, state: 'failed', token });
	} else {
		broadcastLog(
			rt,
			`⚠ Đã xong ${q.name} nhưng chưa nhận được quà (${outcome.status}): ${outcome.error || 'Unknown error'}`,
			'warn'
		);
		sendSSE(rt, 'quest-state', { questId: q.id, index, state: 'claim_failed', token });
	}
}

async function runFarmingForToken(
	rt: UserRuntime,
	token: string,
	mode: 'sequential' | 'parallel',
	targetQuestId?: string
) {
	const bot = new HieuTool(token);
	rt.activeAccountTokens.add(token);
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
			sendSSE(rt, 'orb-update', { balance: initialOrbs, token });
		} catch {}

		const store = await bot.loadQuests();

		if (!targetQuestId) {
			const claimable = store.claimable();
			if (claimable.length > 0) {
				broadcastLog(rt, `Found ${claimable.length} completed unclaimed quest(s)...`, 'info');
				for (const cq of claimable) {
					if (!rt.isRunning) break;
					sendSSE(rt, 'quest-state', { questId: cq.id, state: 'claiming', token });
					const outcome = await store.grabReward(cq.id);
					reportClaimOutcome(rt, cq, token, outcome);
					if (outcome.ok) await emitLiveBalance(rt, bot, token);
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
		sendSSE(rt, 'quests-start', { quests: liveQuests, mode, token });

		const runOne = async (q: Quest, i: number) => {
			sendSSE(rt, 'quest-state', { questId: q.id, index: i, state: 'working', token });
			const claimOutcome = await store.execute(
				q,
				(progress, target) => {
					sendSSE(rt, 'quest-progress', {
						questId: q.id,
						index: i,
						progress,
						target,
						remaining: Math.max(0, target - progress),
						token,
					});
				},
				(retryAfter, message) => {
					broadcastLog(rt, `⚠ [RATE LIMIT] ${message}`, 'warn');
					sendSSE(rt, 'rate-limit', { questId: q.id, index: i, retryAfter, message, token });
				},
				() => !rt.isRunning,
				() => {
					broadcastLog(rt, `⏳ Đang nhận quà: ${q.name}...`, 'info');
					sendSSE(rt, 'quest-state', { questId: q.id, index: i, state: 'claiming', token });
				}
			);
			reportClaimOutcome(rt, q, token, claimOutcome, i);
			if (claimOutcome?.ok) await emitLiveBalance(rt, bot, token);
		};

		if (mode === 'sequential') {
			for (let i = 0; i < pending.length; i++) {
				if (!rt.isRunning) break;
				try {
					await runOne(pending[i], i);
				} catch (err: any) {
					broadcastLog(rt, `✖ Failed ${pending[i].name}: ${err?.message || 'Error'}`, 'error');
					sendSSE(rt, 'quest-state', { questId: pending[i].id, index: i, state: 'failed', token });
				}
			}
		} else {
			await Promise.allSettled(
				pending.map((q, i) =>
					runOne(q, i).catch((err: any) => {
						broadcastLog(rt, `✖ Failed ${q.name}: ${err?.message || 'Error'}`, 'error');
						sendSSE(rt, 'quest-state', { questId: q.id, index: i, state: 'failed', token });
					})
				)
			);
		}

		try {
			const finalBal = await bot.getBalance();
			const gained = finalBal.balance - initialOrbs;
			broadcastLog(rt, `🎉 Done for ${user.username}! Orbs: ${finalBal.balance} (+${gained})`, 'success');
			sendSSE(rt, 'orb-update', { balance: finalBal.balance, gained, token });
		} catch {}
	} catch (err: any) {
		broadcastLog(rt, `Execution error: ${err?.message || err}`, 'error');
		throw err;
	} finally {
		rt.activeAccountTokens.delete(token);
	}
}

async function runSingleQuest(rt: UserRuntime, token: string, questId: string) {
	const runKey = `${token.trim()}:${questId}`;
	if (rt.runningSingleQuests.has(runKey)) {
		throw new Error('Quest is already running!');
	}
	rt.runningSingleQuests.add(runKey);
	rt.activeAccountTokens.add(token);
	rt.singleRunAborted = false;
	sendSSE(rt, 'status', { isRunning: true });
	const bot = getOrCreateBot(rt, token);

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
		sendSSE(rt, 'quest-state', { questId: q.id, state: 'working', token });

		const outcome = await store.execute(
			q,
			(progress, target) => {
				sendSSE(rt, 'quest-progress', {
					questId: q.id,
					progress,
					target,
					remaining: Math.max(0, target - progress),
					token,
				});
			},
			(retryAfter, message) => {
				broadcastLog(rt, `⚠ [RATE LIMIT] ${message}`, 'warn');
				sendSSE(rt, 'rate-limit', { questId: q.id, retryAfter, message, token });
			},
			() => rt.singleRunAborted,
			() => {
				broadcastLog(rt, `⏳ Đang nhận quà: ${q.name}...`, 'info');
				sendSSE(rt, 'quest-state', { questId: q.id, state: 'claiming', token });
			}
		);
		reportClaimOutcome(rt, q, token, outcome);

		try {
			const bal = await bot.getBalance();
			sendSSE(rt, 'orb-update', { balance: bal.balance, token });
		} catch {}
	} catch (err: any) {
		broadcastLog(rt, `✖ Lỗi chạy quest ${questId}: ${err?.message || err}`, 'error');
		sendSSE(rt, 'quest-state', { questId, state: 'failed', token });
	} finally {
		rt.runningSingleQuests.delete(runKey);
		const stillHasSingleForToken = Array.from(rt.runningSingleQuests).some((k) => k.startsWith(`${token.trim()}:`));
		if (!stillHasSingleForToken && !rt.isRunning) {
			rt.activeAccountTokens.delete(token);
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
	targetToken?: string,
	targetQuestId?: string
) {
	if (rt.isRunning) throw new Error('Farming is already running!');
	rt.isRunning = true;
	sendSSE(rt, 'status', { isRunning: true });

	const accounts = await listAccounts(rt.userId);
	if (accounts.length === 0) {
		broadcastLog(rt, '⚠ Bạn chưa thêm tài khoản Discord nào!', 'warn');
		rt.isRunning = false;
		sendSSE(rt, 'status', { isRunning: false });
		return;
	}

	const filtered = targetToken ? accounts.filter((a) => a.token === targetToken) : accounts;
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
				await runFarmingForToken(rt, acc.token, mode, targetQuestId);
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
	const parsedUrl = new URL(req.url || '/', `http://localhost:${PORT}`);
	const pathname = parsedUrl.pathname;

	if (req.method === 'OPTIONS') {
		res.writeHead(204);
		res.end();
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
			db,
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
			res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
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

			const ip = getClientIp(req);
			const rateKey = `${ip}:${normUser}`;
			const rl = checkLoginRateLimit(rateKey);
			if (!rl.allowed) {
				sendJson(res, 429, {
					success: false,
					error: `Thử sai quá nhiều lần. Vui lòng thử lại sau ${Math.ceil((rl.retryAfterSec || 60) / 60)} phút`,
				});
				return;
			}

			const found = await findUserByUsername(normUser);
			if (!found || !verifyPassword(passStr, found.passwordHash)) {
				recordLoginFailure(rateKey);
				sendJson(res, 401, { success: false, error: 'Sai tên đăng nhập hoặc mật khẩu' });
				return;
			}
			if (!found.isActive) {
				sendJson(res, 403, { success: false, error: 'Tài khoản này đã bị khóa bởi quản trị viên' });
				return;
			}

			loginAttempts.delete(rateKey);
			const rawSid = await createSession(found.id, ip, String(req.headers['user-agent'] || ''));
			setSessionCookie(res, req, rawSid);
			sendJson(res, 200, {
				success: true,
				user: { id: found.id, username: found.username, role: found.role },
			});
		} catch (err: any) {
			sendJson(res, 400, { success: false, error: err?.message || 'Invalid login request' });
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
					sendJson(res, 403, { success: false, error: 'Chỉ quản trị viên mới có quyền thao tác mục này' });
					return;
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
					if (!Number.isInteger(targetId)) throw new Error('User ID không hợp lệ');
					if (targetId === reqUser.id && !isActive) throw new Error('Không thể tự khóa chính mình');
					await setUserActive(targetId, Boolean(isActive));
					const users = await listUsers();
					sendJson(res, 200, { success: true, users });
					return;
				}
				if (req.method === 'POST' && pathname === '/api/admin/users/reset-password') {
					const { id, password } = await readJsonBody(req);
					const targetId = Number(id);
					if (!Number.isInteger(targetId)) throw new Error('User ID không hợp lệ');
					await updateUserPassword(targetId, String(password || ''));
					sendJson(res, 200, { success: true });
					return;
				}
				if (req.method === 'POST' && pathname === '/api/admin/users/delete') {
					const { id } = await readJsonBody(req);
					const targetId = Number(id);
					if (!Number.isInteger(targetId)) throw new Error('User ID không hợp lệ');
					if (targetId === reqUser.id) throw new Error('Không thể tự xóa chính mình');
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
			}

			if (req.method === 'GET' && pathname === '/api/config') {
				const accounts = await listAccounts(reqUser.id);
				const liveState = getLiveRunSnapshot(rt);
				sendJson(res, 200, {
					user: { id: reqUser.id, username: reqUser.username, role: reqUser.role },
					isRunning: liveState.isRunning,
					liveState,
					accounts,
					proxy: getProxy(),
					dbConfigured: isDbConfigured(),
					nonecap: nonecapPublicState(rt),
				});
				return;
			}

			if (req.method === 'POST' && pathname === '/api/proxy') {
				const { proxy } = await readJsonBody(req);
				const applied = setProxy(proxy);
				await setSetting(userProxySettingKey(reqUser.id), applied);
				sendSSE(rt, 'proxy-update', { proxy: applied });
				sendJson(res, 200, { success: true, proxy: applied });
				return;
			}

			if (req.method === 'GET' && pathname === '/api/proxy/ip') {
				try {
					const resIp = await fetchWithProxyTransport(
						'https://api.ipify.org?format=json',
						{ method: 'GET', signal: AbortSignal.timeout(8000) } as any,
						getProxy()
					);
					const data = (await resIp.json()) as { ip?: string };
					sendJson(res, 200, { success: true, ip: data?.ip || null, proxy: getProxy() });
				} catch (err: any) {
					sendJson(res, 200, { success: false, error: err?.message || 'Proxy connection failed', proxy: getProxy() });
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
					throw new Error('Key index không hợp lệ');
				}
				const [removed] = entries.splice(idx, 1);
				await persistUserNonecapKeys(rt, entries);
				const state = nonecapPublicState(rt);
				sendSSE(rt, 'nonecap-update', state);
				broadcastLog(rt, `[NoneCap] Đã xóa key ${maskNonecapKey(removed?.key || '')}`, 'info');
				sendJson(res, 200, { success: true, ...state });
				return;
			}

			if (req.method === 'POST' && pathname === '/api/auth/login') {
				const { login, password, label } = await readJsonBody(req);
				if (!login || !password) throw new Error('Vui lòng nhập đầy đủ Email/SĐT và Mật khẩu');
				const resLogin = await loginDiscordAccount(String(login), String(password));
				if (resLogin.ok && resLogin.token) {
					const { accounts, results } = await verifyAndAddTokens(reqUser.id, [resLogin.token], label, true);
					sendJson(res, 200, { success: true, token: resLogin.token, accounts, results });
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
				if (!ticket) throw new Error('Thiếu ticket 2FA');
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
				if (!code || !ticket) throw new Error('Thiếu mã 2FA hoặc ticket');
				const resMfa = await submitDiscordMfa({
					code: String(code),
					ticket: String(ticket),
					mfaType: mfaType || 'totp',
					loginInstanceId: loginInstanceId ?? null,
				});
				if (resMfa.ok && resMfa.token) {
					const { accounts, results } = await verifyAndAddTokens(reqUser.id, [resMfa.token], label, true);
					sendJson(res, 200, { success: true, token: resMfa.token, accounts, results });
					return;
				}
				sendJson(res, 400, { success: false, error: resMfa.error || 'Mã 2FA không đúng' });
				return;
			}

			if (req.method === 'GET' && pathname === '/api/accounts') {
				const accounts = await listAccounts(reqUser.id);
				sendJson(res, 200, { success: true, accounts });
				return;
			}

			if (req.method === 'POST' && pathname === '/api/accounts/add') {
				const { token, label, verify } = await readJsonBody(req);
				if (!token) throw new Error('Token is required');
				const tokenList = Array.isArray(token)
					? token.map((t) => String(t).trim()).filter(Boolean)
					: String(token)
							.split(/[\n\r,;\s]+/)
							.map((t) => t.trim())
							.filter(Boolean);
				if (tokenList.length === 0) throw new Error('No valid tokens found in input');
				const { accounts, results } = await verifyAndAddTokens(reqUser.id, tokenList, label, verify !== false);
				sendJson(res, 200, { success: true, accounts, results });
				return;
			}

			if (req.method === 'POST' && pathname === '/api/accounts/delete') {
				const { token } = await readJsonBody(req);
				const owned = await requireOwnedToken(reqUser.id, token);
				await deleteAccount(reqUser.id, owned);
				rt.botPoolByToken.delete(owned);
				const accounts = await listAccounts(reqUser.id);
				sendJson(res, 200, { success: true, accounts });
				return;
			}

			if (req.method === 'POST' && pathname === '/api/account-info') {
				const { token } = await readJsonBody(req);
				const owned = await requireOwnedToken(reqUser.id, token);
				const data = await fetchAccountDetails(owned);
				sendJson(res, 200, { success: true, data });
				return;
			}

			if (req.method === 'POST' && pathname === '/api/claim-quest') {
				const { token, questId } = await readJsonBody(req);
				if (!questId) throw new Error('token and questId are required');
				const owned = await requireOwnedToken(reqUser.id, token);
				const bot = new HieuTool(owned);
				const store = await bot.loadQuests();
				const quest = store.find(String(questId));
				if (!quest) throw new Error(`Quest ${questId} not found`);
				const outcome = await store.grabReward(String(questId));
				const balance = outcome.ok ? await emitLiveBalance(rt, bot, owned) : null;
				sendJson(res, 200, { success: outcome.ok, outcome, balance });
				return;
			}

			if (req.method === 'POST' && pathname === '/api/run') {
				const { mode, targetToken, targetQuestId } = await readJsonBody(req);
				if (targetQuestId) {
					const owned = await requireOwnedToken(reqUser.id, targetToken);
					const runKey = `${owned}:${targetQuestId}`;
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
				const ownedTarget = targetToken ? await requireOwnedToken(reqUser.id, targetToken) : undefined;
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
			sendJson(res, 400, { success: false, error: err?.message || 'Request failed' });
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
