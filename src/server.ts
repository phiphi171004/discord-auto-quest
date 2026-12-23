import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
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
	TaskType,
	isSupportedTaskType,
	Quest,
	ClaimRewardOutcome,
	setProxy,
	getProxy,
	maskProxyUrl,
	fetchWithProxyTransport,
	loginDiscordAccount,
	sendDiscordMfaSms,
	submitDiscordMfa,
	getNonecapKeyPool,
	setNonecapKeyPool,
	checkNonecapKey,
	maskNonecapKey,
	hasNonecapKey,
	onEngineLog,
	onNonecapPoolChange,
	NonecapKeyEntry,
} from './engine';
import {
	initDb,
	checkDbHealth,
	isDbConfigured,
	listAccounts,
	upsertAccount,
	deleteAccount,
	getSetting,
	setSetting,
	closeDb,
} from './db';

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const WEB_PASS = (process.env.WEB_PASS || '').trim();
const PUBLIC_INDEX_PATH = path.resolve(__dirname, '..', 'public', 'index.html');

const runningSingleQuests = new Set<string>();
const botPoolByToken = new Map<string, HieuTool>();
const activeAccountTokens = new Set<string>();
const liveQuestStates = new Map<string, Map<string, { state?: string; progress?: number; target?: number }>>();
const recentLogs: { message: string; type: string; timestamp: string }[] = [];
const MAX_RECENT_LOGS = 80;
let singleRunAborted = false;
let isRunning = false;
let sseClients: http.ServerResponse[] = [];

function recordLiveQuestState(
	token: string,
	questId: string,
	patch: { state?: string; progress?: number; target?: number }
) {
	if (!token || !questId) return;
	let byQuest = liveQuestStates.get(token);
	if (!byQuest) {
		byQuest = new Map();
		liveQuestStates.set(token, byQuest);
	}
	const prev = byQuest.get(questId) ?? {};
	byQuest.set(questId, {
		...prev,
		...(patch.state !== undefined ? { state: patch.state } : {}),
		...(typeof patch.progress === 'number' ? { progress: patch.progress } : {}),
		...(typeof patch.target === 'number' ? { target: patch.target } : {}),
	});
}

function clearRunningLiveStates() {
	activeAccountTokens.clear();
	for (const byQuest of liveQuestStates.values()) {
		for (const [qid, entry] of byQuest.entries()) {
			if (entry.state === 'working' || entry.state === 'claiming' || entry.state === 'waiting') {
				byQuest.delete(qid);
			}
		}
	}
}

function getLiveRunSnapshot() {
	const questStates: Record<string, Record<string, { state?: string; progress?: number; target?: number }>> = {};
	for (const [tok, byQuest] of liveQuestStates.entries()) {
		if (byQuest.size === 0) continue;
		questStates[tok] = Object.fromEntries(byQuest.entries());
	}
	return {
		isRunning: isRunning || runningSingleQuests.size > 0,
		runningTokens: Array.from(activeAccountTokens),
		questStates,
		recentLogs,
	};
}

function getOrCreateBot(token: string): HieuTool {
	const key = token.trim();
	let bot = botPoolByToken.get(key);
	if (!bot) {
		bot = new HieuTool(key);
		botPoolByToken.set(key, bot);
	}
	return bot;
}

function sendSSE(event: string, data: unknown) {
	if (data && typeof data === 'object') {
		const d = data as any;
		if (event === 'quest-state' && d.token && d.questId) {
			recordLiveQuestState(d.token, d.questId, { state: d.state });
		} else if (event === 'quest-progress' && d.token && d.questId) {
			recordLiveQuestState(d.token, d.questId, { progress: d.progress, target: d.target });
		} else if (event === 'quests-start' && d.token && Array.isArray(d.quests)) {
			for (const q of d.quests) {
				if (q?.id) recordLiveQuestState(d.token, q.id, { state: q.state, target: q.target });
			}
		}
	}
	const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
	for (const client of sseClients) {
		try {
			client.write(msg);
		} catch {}
	}
}

function broadcastLog(message: string, type: 'info' | 'success' | 'warn' | 'error' = 'info') {
	const entry = { message, type, timestamp: new Date().toLocaleTimeString() };
	recentLogs.push(entry);
	if (recentLogs.length > MAX_RECENT_LOGS) {
		recentLogs.splice(0, recentLogs.length - MAX_RECENT_LOGS);
	}
	sendSSE('log', entry);
}

// Log từ engine (NoneCap, claim, login) đi chung kênh SSE với server.
onEngineLog((message, type) => broadcastLog(message, type));

const NONECAP_KEYS_SETTING = 'nonecap_keys';

function nonecapPublicState() {
	const pool = getNonecapKeyPool();
	return {
		envKey: Boolean((process.env.NONECAP_KEY || '').trim()),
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

async function persistNonecapKeys(entries: NonecapKeyEntry[]): Promise<void> {
	setNonecapKeyPool(entries);
	await setSetting(NONECAP_KEYS_SETTING, JSON.stringify(getNonecapKeyPool()));
}

// Engine báo khi key bị đánh dấu exhausted/invalid hoặc usedCount tăng trong lúc chạy:
// ghi lại trạng thái để restart không thử lại key chết.
onNonecapPoolChange(() => {
	setSetting(NONECAP_KEYS_SETTING, JSON.stringify(getNonecapKeyPool())).catch((err: any) => {
		console.error('[NoneCap] Không lưu được trạng thái key vào DB:', err?.message || err);
	});
});

async function loadNonecapKeysFromDb(): Promise<void> {
	const raw = await getSetting(NONECAP_KEYS_SETTING);
	if (!raw) return;
	try {
		const parsed = JSON.parse(raw);
		if (Array.isArray(parsed)) {
			setNonecapKeyPool(parsed as NonecapKeyEntry[]);
			const active = getNonecapKeyPool().filter((e) => e.status === 'active').length;
			console.log(`[NoneCap] Đã nạp ${active} key active từ Supabase.`);
		}
	} catch (err: any) {
		console.error('[NoneCap] Không parse được nonecap_keys từ DB:', err?.message || err);
	}
}

function readJsonBody(req: http.IncomingMessage): Promise<any> {
	return new Promise((resolve, reject) => {
		let body = '';
		let size = 0;
		const MAX_BYTES = 1024 * 1024;
		req.on('data', (chunk: Buffer | string) => {
			size += Buffer.byteLength(chunk);
			if (size > MAX_BYTES) {
				reject(new Error('Request body too large'));
				req.destroy();
				return;
			}
			body += chunk;
		});
		req.on('end', () => {
			try {
				resolve(body ? JSON.parse(body) : {});
			} catch {
				reject(new Error('Invalid JSON payload'));
			}
		});
		req.on('error', reject);
	});
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown) {
	res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
	res.end(JSON.stringify(payload));
}

function timingSafeEquals(a: string, b: string): boolean {
	const bufA = Buffer.from(a);
	const bufB = Buffer.from(b);
	if (bufA.length !== bufB.length) return false;
	return crypto.timingSafeEqual(bufA, bufB);
}

const SESSION_COOKIE_NAME = 'piupiu_session';
const SESSION_MAX_AGE_SEC = 30 * 24 * 60 * 60;

function parseCookies(header?: string): Record<string, string> {
	const out: Record<string, string> = {};
	if (!header) return out;
	for (const part of header.split(';')) {
		const idx = part.indexOf('=');
		if (idx <= 0) continue;
		const k = part.slice(0, idx).trim();
		const v = part.slice(idx + 1).trim();
		if (k) out[k] = decodeURIComponent(v);
	}
	return out;
}

function signSessionToken(issuedAtSec: number): string {
	const payload = String(issuedAtSec);
	const sig = crypto.createHmac('sha256', `piupiu-web-auth:${WEB_PASS}`).update(payload).digest('hex');
	return `${payload}.${sig}`;
}

function verifySessionToken(token?: string): boolean {
	if (!token || !WEB_PASS) return false;
	const parts = token.split('.');
	if (parts.length !== 2) return false;
	const issuedAtSec = Number(parts[0]);
	if (!Number.isFinite(issuedAtSec)) return false;
	const ageSec = Math.floor(Date.now() / 1000) - issuedAtSec;
	if (ageSec < -60 || ageSec > SESSION_MAX_AGE_SEC) return false;
	const expected = signSessionToken(issuedAtSec);
	return timingSafeEquals(token, expected);
}

function isWebAuthenticated(req: http.IncomingMessage): boolean {
	if (!WEB_PASS) return true;
	const cookies = parseCookies(req.headers.cookie);
	if (verifySessionToken(cookies[SESSION_COOKIE_NAME])) return true;
	const header = req.headers.authorization || '';
	if (header.startsWith('Basic ')) {
		const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
		const sep = decoded.indexOf(':');
		const pass = sep >= 0 ? decoded.slice(sep + 1) : decoded;
		if (timingSafeEquals(pass, WEB_PASS)) return true;
	}
	return false;
}

function setSessionCookie(res: http.ServerResponse, req: http.IncomingMessage, token: string | null) {
	const isHttps =
		String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https' ||
		Boolean((req.socket as any)?.encrypted);
	const parts = [
		`${SESSION_COOKIE_NAME}=${token ? encodeURIComponent(token) : ''}`,
		'HttpOnly',
		'Path=/',
		'SameSite=Lax',
		`Max-Age=${token ? SESSION_MAX_AGE_SEC : 0}`,
	];
	if (isHttps) parts.push('Secure');
	res.setHeader('Set-Cookie', parts.join('; '));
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

async function verifyAndAddTokens(tokens: string[], label?: string, verify: boolean = true) {
	const existing = await listAccounts();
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
			await upsertAccount(trimmed, newLabel);
			existingSet.add(trimmed);
			results.push({ token: trimmed, success: true, username: newLabel });
			continue;
		}

		try {
			const bot = new HieuTool(trimmed);
			const user = (await bot.rest.get('/users/@me')) as any;
			const newLabel = label || user.global_name || user.username || `Account #${existingSet.size + 1}`;
			await upsertAccount(trimmed, newLabel);
			existingSet.add(trimmed);
			results.push({ token: trimmed, success: true, username: user.username });
		} catch (err: any) {
			results.push({ token: trimmed, success: false, error: err?.message || 'Invalid token' });
		}
		await new Promise((r) => setTimeout(r, 400));
	}

	const accounts = await listAccounts();
	return { accounts, results };
}

async function emitLiveBalance(bot: HieuTool, token: string): Promise<number | null> {
	try {
		const bal = await bot.getBalance();
		sendSSE('orb-update', { balance: bal.balance, token });
		return bal.balance;
	} catch {
		return null;
	}
}

function reportClaimOutcome(q: Quest, token: string, outcome: ClaimRewardOutcome | null, index?: number) {
	if (!outcome) {
		broadcastLog(`✔ Completed: ${q.name}`, 'info');
		sendSSE('quest-state', { questId: q.id, index, state: 'done', token });
		return;
	}
	if (outcome.ok) {
		broadcastLog(`★ Completed & Claimed: ${q.name}`, 'success');
		sendSSE('quest-state', { questId: q.id, index, state: 'claimed', token });
	} else if (outcome.status === 'captcha_required') {
		broadcastLog(
			`⚠ ${q.name}: Discord yêu cầu CAPTCHA nhưng chưa giải được — kiểm tra NoneCap key hoặc nhận quà thủ công trong ứng dụng Discord.`,
			'warn'
		);
		sendSSE('quest-state', { questId: q.id, index, state: 'captcha_required', token });
	} else if (!q.isCompleted()) {
		broadcastLog(`✖ Chưa hoàn thành ${q.name}: ${outcome.error || 'Unknown error'}`, 'error');
		sendSSE('quest-state', { questId: q.id, index, state: 'failed', token });
	} else {
		broadcastLog(`⚠ Đã xong ${q.name} nhưng chưa nhận được quà (${outcome.status}): ${outcome.error || 'Unknown error'}`, 'warn');
		sendSSE('quest-state', { questId: q.id, index, state: 'claim_failed', token });
	}
}

async function runFarmingForToken(token: string, mode: 'sequential' | 'parallel', targetQuestId?: string) {
	const bot = new HieuTool(token);
	activeAccountTokens.add(token);
	try {
		const user = (await bot.rest.get('/users/@me')) as any;
		broadcastLog(`Connected as ${user.username} (ID: ${user.id})`, 'success');
		if (!user.verified) {
			broadcastLog(`⚠ Tài khoản ${user.username} chưa xác minh email.`, 'warn');
		}

		let initialOrbs = 0;
		try {
			const bal = await bot.getBalance();
			initialOrbs = bal.balance;
			sendSSE('orb-update', { balance: initialOrbs, token });
		} catch {}

		const store = await bot.loadQuests();

		if (!targetQuestId) {
			const claimable = store.claimable();
			if (claimable.length > 0) {
				broadcastLog(`Found ${claimable.length} completed unclaimed quest(s)...`, 'info');
				for (const cq of claimable) {
					if (!isRunning) break;
					sendSSE('quest-state', { questId: cq.id, state: 'claiming', token });
					const outcome = await store.grabReward(cq.id);
					reportClaimOutcome(cq, token, outcome);
					if (outcome.ok) await emitLiveBalance(bot, token);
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

		broadcastLog(`Found ${pending.length} pending quests for ${user.username}`, 'info');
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
		sendSSE('quests-start', { quests: liveQuests, mode, token });

		const runOne = async (q: Quest, i: number) => {
			sendSSE('quest-state', { questId: q.id, index: i, state: 'working', token });
			const claimOutcome = await store.execute(
				q,
				(progress, target) => {
					sendSSE('quest-progress', {
						questId: q.id,
						index: i,
						progress,
						target,
						remaining: Math.max(0, target - progress),
						token,
					});
				},
				(retryAfter, message) => {
					broadcastLog(`⚠ [RATE LIMIT] ${message}`, 'warn');
					sendSSE('rate-limit', { questId: q.id, index: i, retryAfter, message, token });
				},
				() => !isRunning,
				() => {
					broadcastLog(`⏳ Đang nhận quà: ${q.name}...`, 'info');
					sendSSE('quest-state', { questId: q.id, index: i, state: 'claiming', token });
				}
			);
			reportClaimOutcome(q, token, claimOutcome, i);
			if (claimOutcome?.ok) await emitLiveBalance(bot, token);
		};

		if (mode === 'sequential') {
			for (let i = 0; i < pending.length; i++) {
				if (!isRunning) break;
				try {
					await runOne(pending[i], i);
				} catch (err: any) {
					broadcastLog(`✖ Failed ${pending[i].name}: ${err?.message || 'Error'}`, 'error');
					sendSSE('quest-state', { questId: pending[i].id, index: i, state: 'failed', token });
				}
			}
		} else {
			await Promise.allSettled(
				pending.map((q, i) =>
					runOne(q, i).catch((err: any) => {
						broadcastLog(`✖ Failed ${q.name}: ${err?.message || 'Error'}`, 'error');
						sendSSE('quest-state', { questId: q.id, index: i, state: 'failed', token });
					})
				)
			);
		}

		try {
			const finalBal = await bot.getBalance();
			const gained = finalBal.balance - initialOrbs;
			broadcastLog(`🎉 Done for ${user.username}! Orbs: ${finalBal.balance} (+${gained})`, 'success');
			sendSSE('orb-update', { balance: finalBal.balance, gained, token });
		} catch {}
	} catch (err: any) {
		broadcastLog(`Execution error: ${err?.message || err}`, 'error');
		throw err;
	} finally {
		activeAccountTokens.delete(token);
	}
}

async function runSingleQuest(token: string, questId: string) {
	const runKey = `${token.trim()}:${questId}`;
	if (runningSingleQuests.has(runKey)) {
		throw new Error('Quest is already running!');
	}
	runningSingleQuests.add(runKey);
	activeAccountTokens.add(token);
	singleRunAborted = false;
	sendSSE('status', { isRunning: true });
	const bot = getOrCreateBot(token);

	try {
		const store = await bot.loadQuests();
		const q = store.find(questId);
		if (!q || q.isClaimed()) {
			broadcastLog(`⚠ Quest ${questId} không tồn tại hoặc đã claim!`, 'warn');
			return;
		}
		if (!q.isCompleted() && !isSupportedTaskType(q.detectTaskType())) {
			broadcastLog(`⚠ Bỏ qua quest ${q.name}: loại ${q.detectTaskType() || 'UNKNOWN'} không hỗ trợ auto`, 'warn');
			return;
		}
		broadcastLog(`🚀 Bắt đầu chạy quest lẻ: ${q.name}...`, 'info');
		sendSSE('quest-state', { questId: q.id, state: 'working', token });

		const outcome = await store.execute(
			q,
			(progress, target) => {
				sendSSE('quest-progress', {
					questId: q.id,
					progress,
					target,
					remaining: Math.max(0, target - progress),
					token,
				});
			},
			(retryAfter, message) => {
				broadcastLog(`⚠ [RATE LIMIT] ${message}`, 'warn');
				sendSSE('rate-limit', { questId: q.id, retryAfter, message, token });
			},
			() => singleRunAborted,
			() => {
				broadcastLog(`⏳ Đang nhận quà: ${q.name}...`, 'info');
				sendSSE('quest-state', { questId: q.id, state: 'claiming', token });
			}
		);
		reportClaimOutcome(q, token, outcome);

		try {
			const bal = await bot.getBalance();
			sendSSE('orb-update', { balance: bal.balance, token });
		} catch {}
	} catch (err: any) {
		broadcastLog(`✖ Lỗi chạy quest ${questId}: ${err?.message || err}`, 'error');
		sendSSE('quest-state', { questId, state: 'failed', token });
	} finally {
		runningSingleQuests.delete(runKey);
		const stillHasSingleForToken = Array.from(runningSingleQuests).some((k) => k.startsWith(`${token.trim()}:`));
		if (!stillHasSingleForToken && !isRunning) {
			activeAccountTokens.delete(token);
		}
		if (!isRunning && runningSingleQuests.size === 0) {
			clearRunningLiveStates();
			sendSSE('status', { isRunning: false });
		}
	}
}

async function runFarmingAll(mode: 'sequential' | 'parallel', targetToken?: string, targetQuestId?: string) {
	if (isRunning) throw new Error('Farming is already running!');
	isRunning = true;
	sendSSE('status', { isRunning: true });

	const accounts = await listAccounts();
	if (accounts.length === 0) {
		broadcastLog('⚠ Chưa có tài khoản nào trong Supabase!', 'warn');
		isRunning = false;
		sendSSE('status', { isRunning: false });
		return;
	}

	const filtered = targetToken ? accounts.filter((a) => a.token === targetToken) : accounts;
	if (filtered.length === 0) {
		broadcastLog('⚠ Không tìm thấy tài khoản đích!', 'warn');
		isRunning = false;
		sendSSE('status', { isRunning: false });
		return;
	}

	broadcastLog(`🚀 Bắt đầu chạy ${filtered.length} tài khoản ở chế độ [${mode.toUpperCase()}]...`, 'info');
	try {
		for (let i = 0; i < filtered.length; i++) {
			if (!isRunning) break;
			const acc = filtered[i];
			broadcastLog(`>>> Account [${i + 1}/${filtered.length}]: ${acc.label} <<<`, 'info');
			try {
				await runFarmingForToken(acc.token, mode, targetQuestId);
			} catch (err: any) {
				broadcastLog(`Error processing account ${acc.label}: ${err?.message || err}`, 'error');
			}
		}
	} finally {
		isRunning = false;
		clearRunningLiveStates();
		broadcastLog('✨ Hoàn tất phiên chạy.', 'success');
		sendSSE('status', { isRunning: false });
	}
}

const server = http.createServer(async (req, res) => {
	const parsedUrl = new URL(req.url || '/', `http://localhost:${PORT}`);
	const pathname = parsedUrl.pathname;

	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
	res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

	if (req.method === 'OPTIONS') {
		res.writeHead(204);
		res.end();
		return;
	}

	// Render & UptimeRobot health / keep-alive endpoints (không cần auth, hỗ trợ cả GET và HEAD)
	const isHealthRoute =
		pathname === '/health' ||
		pathname === '/heal' ||
		pathname === '/api/health' ||
		pathname === '/api/heal';
	if (isHealthRoute && (req.method === 'GET' || req.method === 'HEAD')) {
		res.setHeader('Cache-Control', 'no-store');
		if (req.method === 'HEAD') {
			res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
			res.end();
			return;
		}
		const db = await checkDbHealth();
		sendJson(res, 200, {
			ok: true,
			status: 'alive',
			service: 'piupiu-quest-web',
			isRunning,
			db,
			proxy: maskProxyUrl(getProxy()),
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
		sendJson(res, 200, {
			authRequired: Boolean(WEB_PASS),
			authenticated: isWebAuthenticated(req),
		});
		return;
	}

	if (req.method === 'POST' && pathname === '/api/web-auth/login') {
		try {
			const { password } = await readJsonBody(req);
			if (!WEB_PASS) {
				sendJson(res, 200, { success: true, authRequired: false });
				return;
			}
			const passStr = String(password || '');
			if (!timingSafeEquals(passStr, WEB_PASS)) {
				sendJson(res, 401, { success: false, error: 'Mật khẩu truy cập không đúng' });
				return;
			}
			const sessionToken = signSessionToken(Math.floor(Date.now() / 1000));
			setSessionCookie(res, req, sessionToken);
			sendJson(res, 200, { success: true });
		} catch (err: any) {
			sendJson(res, 400, { success: false, error: err?.message || 'Invalid login request' });
		}
		return;
	}

	if (req.method === 'POST' && pathname === '/api/web-auth/logout') {
		setSessionCookie(res, req, null);
		sendJson(res, 200, { success: true });
		return;
	}

	if (!isWebAuthenticated(req)) {
		sendJson(res, 401, { success: false, error: 'Chưa đăng nhập', authRequired: true });
		return;
	}

	if (pathname === '/api/events') {
		res.writeHead(200, {
			'Content-Type': 'text/event-stream',
			'Cache-Control': 'no-cache',
			Connection: 'keep-alive',
			'X-Accel-Buffering': 'no',
		});
		res.write(`data: ${JSON.stringify({ type: 'connected' })}\n\n`);
		res.write(`event: live-snapshot\ndata: ${JSON.stringify(getLiveRunSnapshot())}\n\n`);
		sseClients.push(res);
		const heartbeat = setInterval(() => {
			try {
				res.write(': ping\n\n');
			} catch {}
		}, 25_000);
		req.on('close', () => {
			clearInterval(heartbeat);
			sseClients = sseClients.filter((c) => c !== res);
		});
		return;
	}

	try {
		if (req.method === 'GET' && pathname === '/api/config') {
			const accounts = await listAccounts();
			const liveState = getLiveRunSnapshot();
			sendJson(res, 200, {
				isRunning: liveState.isRunning,
				liveState,
				accounts,
				proxy: getProxy(),
				dbConfigured: isDbConfigured(),
				nonecap: nonecapPublicState(),
			});
			return;
		}

		if (req.method === 'POST' && pathname === '/api/proxy') {
			const { proxy } = await readJsonBody(req);
			const applied = setProxy(proxy);
			await setSetting('proxy', applied);
			sendSSE('proxy-update', { proxy: applied });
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
			sendJson(res, 200, { success: true, ...nonecapPublicState() });
			return;
		}

		if (req.method === 'POST' && pathname === '/api/nonecap-keys') {
			const body = await readJsonBody(req);
			const rawList: string[] = Array.isArray(body?.keys)
				? body.keys.map((k: any) => String(k))
				: String(body?.keys ?? '')
						.split(/[\n\r,;\s]+/)
						.map((k) => k.trim());
			// Giữ thứ tự, bỏ trùng và bỏ key rỗng.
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

			await persistNonecapKeys(entries);
			const state = nonecapPublicState();
			sendSSE('nonecap-update', state);
			broadcastLog(
				`[NoneCap] Đã lưu ${entries.length} key (${state.activeCount} active, ${state.envKey ? 'có' : 'không'} key env)`,
				'info'
			);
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
			await persistNonecapKeys(entries);
			const state = nonecapPublicState();
			sendSSE('nonecap-update', state);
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
			await persistNonecapKeys(entries);
			const state = nonecapPublicState();
			sendSSE('nonecap-update', state);
			broadcastLog(`[NoneCap] Đã xóa key ${maskNonecapKey(removed?.key || '')}`, 'info');
			sendJson(res, 200, { success: true, ...state });
			return;
		}

		if (req.method === 'POST' && pathname === '/api/auth/login') {
			const { login, password, label } = await readJsonBody(req);
			if (!login || !password) throw new Error('Vui lòng nhập đầy đủ Email/SĐT và Mật khẩu');
			const resLogin = await loginDiscordAccount(String(login), String(password));
			if (resLogin.ok && resLogin.token) {
				const { accounts, results } = await verifyAndAddTokens([resLogin.token], label, true);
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
				const { accounts, results } = await verifyAndAddTokens([resMfa.token], label, true);
				sendJson(res, 200, { success: true, token: resMfa.token, accounts, results });
				return;
			}
			sendJson(res, 400, { success: false, error: resMfa.error || 'Mã 2FA không đúng' });
			return;
		}

		if (req.method === 'GET' && pathname === '/api/accounts') {
			const accounts = await listAccounts();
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
			const { accounts, results } = await verifyAndAddTokens(tokenList, label, verify !== false);
			sendJson(res, 200, { success: true, accounts, results });
			return;
		}

		if (req.method === 'POST' && pathname === '/api/accounts/delete') {
			const { token } = await readJsonBody(req);
			if (!token) throw new Error('Token is required');
			await deleteAccount(String(token));
			botPoolByToken.delete(String(token).trim());
			const accounts = await listAccounts();
			sendJson(res, 200, { success: true, accounts });
			return;
		}

		if (req.method === 'POST' && pathname === '/api/account-info') {
			const { token } = await readJsonBody(req);
			const data = await fetchAccountDetails(String(token || ''));
			sendJson(res, 200, { success: true, data });
			return;
		}

		if (req.method === 'POST' && pathname === '/api/claim-quest') {
			const { token, questId } = await readJsonBody(req);
			if (!token || !questId) throw new Error('token and questId are required');
			const tokenStr = String(token);
			const bot = new HieuTool(tokenStr);
			const store = await bot.loadQuests();
			const quest = store.find(String(questId));
			if (!quest) throw new Error(`Quest ${questId} not found`);
			const outcome = await store.grabReward(String(questId));
			const balance = outcome.ok ? await emitLiveBalance(bot, tokenStr) : null;
			sendJson(res, 200, { success: outcome.ok, outcome, balance });
			return;
		}

		if (req.method === 'POST' && pathname === '/api/run') {
			const { mode, targetToken, targetQuestId } = await readJsonBody(req);
			if (targetQuestId) {
				const tokenToUse = String(targetToken || '').trim();
				if (!tokenToUse) throw new Error('Token is required');
				const runKey = `${tokenToUse}:${targetQuestId}`;
				if (runningSingleQuests.has(runKey)) {
					sendJson(res, 409, { success: false, error: 'Nhiệm vụ này đang chạy rồi!' });
					return;
				}
				runSingleQuest(tokenToUse, String(targetQuestId)).catch((err) =>
					console.error('[runSingleQuest Error]:', err?.message || err)
				);
				sendJson(res, 200, { success: true, message: 'Single quest started' });
				return;
			}
			if (isRunning) {
				sendJson(res, 409, { success: false, error: 'Farming is already running!' });
				return;
			}
			runFarmingAll(mode === 'sequential' ? 'sequential' : 'parallel', targetToken, targetQuestId).catch((err) =>
				console.error('[runFarmingAll Error]:', err?.message || err)
			);
			sendJson(res, 200, { success: true, message: 'Farming started' });
			return;
		}

		if (req.method === 'POST' && pathname === '/api/stop') {
			isRunning = false;
			singleRunAborted = true;
			clearRunningLiveStates();
			broadcastLog('⛔ Farming stopped by user', 'warn');
			sendSSE('status', { isRunning: false });
			sendJson(res, 200, { success: true });
			return;
		}

		if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
			fs.readFile(PUBLIC_INDEX_PATH, (err, content) => {
				if (err) {
					res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
					res.end('Error loading public/index.html');
					return;
				}
				res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
				res.end(content);
			});
			return;
		}

		res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
		res.end('Not Found');
	} catch (err: any) {
		sendJson(res, 400, { success: false, error: err?.message || 'Request failed' });
	}
});

async function bootstrap() {
	try {
		await initDb();
		const savedProxy = await getSetting('proxy');
		if (savedProxy) {
			setProxy(savedProxy);
			console.log(`[Proxy] Loaded global proxy from Supabase: ${maskProxyUrl(savedProxy)}`);
		} else if (process.env.PROXY || getProxy()) {
			const applied = setProxy(process.env.PROXY || getProxy());
			console.log(`[Proxy] Using env PROXY: ${maskProxyUrl(applied)}`);
		}
		await loadNonecapKeysFromDb();
		if (hasNonecapKey()) {
			console.log('[NoneCap] Sẵn sàng tự động giải hCaptcha khi claim/login.');
		} else {
			console.log('[NoneCap] Chưa có key — claim gặp captcha sẽ báo cần xử lý thủ công.');
		}
	} catch (err: any) {
		console.error('[Bootstrap DB Warning]:', err?.message || err);
	}

	server.listen(PORT, HOST, () => {
		console.log(`🌐 PIU~PIU Web Server listening on http://${HOST}:${PORT}`);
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
