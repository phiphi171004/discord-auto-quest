import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');
import { randomUUID } from 'node:crypto';
import { Client, APIGatewayBotInfo } from '@discordjs/core';
import { RequestInit, Agent, ProxyAgent, Dispatcher, fetch as undiciFetch } from 'undici';
import { REST, DefaultRestOptions, ResponseLike } from '@discordjs/rest';
import { WebSocketManager, WebSocketShard } from '@discordjs/ws';
import { GatewaySendPayload, GatewayOpcodes } from 'discord-api-types/v10';

const customUndiciAgent = new Agent({
	connect: {
		timeout: 15_000,
		lookup: (hostname, options, cb) => dns.lookup(hostname, { ...options, family: 4 }, cb),
	},
});

export function normalizeProxyUrl(raw?: string | null): string | undefined {
	const trimmed = (raw || '').trim();
	if (!trimmed) return undefined;

	let scheme = 'http';
	let rest = trimmed;
	const schemeMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/);
	if (schemeMatch) {
		scheme = schemeMatch[1].toLowerCase();
		rest = schemeMatch[2];
	}

	// Hỗ trợ định dạng ip:port:user:pass
	const parts = rest.split(':');
	if (parts.length === 4 && !rest.includes('@') && /^\d+$/.test(parts[1])) {
		const [host, port, user, pass] = parts;
		return `${scheme}://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
	}

	return `${scheme}://${rest}`;
}

export function maskProxyUrl(proxyUrl?: string | null): string | null {
	if (!proxyUrl) return null;
	return proxyUrl.replace(/:([^:@/]+)@/, ':***@');
}

let activeProxyUrl: string | null =
	normalizeProxyUrl(process.env.PROXY || process.env.HTTP_PROXY || process.env.HTTPS_PROXY) ?? null;
let cachedProxyUrl: string | null = null;
let cachedProxyAgent: ProxyAgent | null = null;

export function getProxy(): string | null {
	return activeProxyUrl;
}

export function getActiveDispatcher(): Dispatcher {
	if (!activeProxyUrl) return customUndiciAgent;
	if (cachedProxyAgent && cachedProxyUrl === activeProxyUrl) {
		return cachedProxyAgent;
	}
	cachedProxyAgent = new ProxyAgent({
		uri: activeProxyUrl,
		requestTls: { timeout: 15_000 },
		proxyTls: { timeout: 15_000 },
	});
	cachedProxyUrl = activeProxyUrl;
	return cachedProxyAgent;
}

export type Snowflake = string;

export interface QuestApplication {
	id: Snowflake;
	name: string;
	link: string;
}

export interface QuestGradient {
	primary: string;
	secondary: string;
}

export interface QuestMessages {
	quest_name: string;
	game_title: string;
	game_publisher: string;
}

export interface QuestTask {
	event_name: string;
	target: number;
	external_ids?: string[];
	title?: string;
	description?: string;
}

export enum TaskType {
	WATCH_VIDEO = 'WATCH_VIDEO',
	PLAY_ON_DESKTOP = 'PLAY_ON_DESKTOP',
	STREAM_ON_DESKTOP = 'STREAM_ON_DESKTOP',
	PLAY_ACTIVITY = 'PLAY_ACTIVITY',
	WATCH_VIDEO_ON_MOBILE = 'WATCH_VIDEO_ON_MOBILE',
	PLAY_ON_XBOX = 'PLAY_ON_XBOX',
	PLAY_ON_PLAYSTATION = 'PLAY_ON_PLAYSTATION',
}

export interface QuestTaskConfig {
	type: number;
	join_operator: string;
	tasks: Record<TaskType, QuestTask>;
	enrollment_url?: string;
	developer_application_id?: Snowflake;
}

export interface QuestTaskConfigV2 {
	join_operator: string;
	tasks: Record<TaskType, QuestTask & { type: string; applications?: { id: string }[] }>;
}

export interface QuestRewardMessages {
	name: string;
	name_with_article: string;
	reward_redemption_instructions_by_platform?: Record<number, string>;
}

export enum QuestRewardType {
	REWARD_CODE = 1,
	IN_GAME = 2,
	COLLECTIBLE = 3,
	VIRTUAL_CURRENCY = 4,
	FRACTIONAL_PREMIUM = 5,
}

export enum QuestPlatform {
	CROSS_PLATFORM = 0,
	XBOX = 1,
	PLAYSTATION = 2,
	SWITCH = 3,
	PC = 4,
}

export const QUEST_LOCATION_HOME_DESKTOP = 11;

export interface QuestReward {
	type: number;
	sku_id: Snowflake;
	asset?: string | null;
	asset_video?: string | null;
	messages: QuestRewardMessages;
	approximate_count?: number | null;
	redemption_link?: string | null;
	expires_at?: string | null;
	orb_quantity?: number;
	premium_orb_quantity?: number;
	quantity?: number;
}

export interface QuestRewardsConfig {
	assignment_method: number;
	rewards: QuestReward[];
	rewards_expire_at: string | null;
	platforms: number[] | number;
}

export interface QuestAssets {
	hero: string;
	hero_video: string | null;
	quest_bar_hero: string;
	quest_bar_hero_video: string | null;
	game_tile: string;
	logotype: string;
}

export interface QuestConfig {
	id: Snowflake;
	config_version: number;
	starts_at: string;
	expires_at: string;
	features: number;
	application: QuestApplication;
	assets: QuestAssets;
	colors: QuestGradient;
	messages: QuestMessages;
	task_config?: QuestTaskConfig;
	task_config_v2?: QuestTaskConfigV2;
	rewards_config: QuestRewardsConfig;
}

export interface QuestTaskProgress {
	event_name: string;
	value: number;
	updated_at: string;
	completed_at: string | null;
}

export interface QuestUserStatus {
	user_id: Snowflake;
	quest_id?: Snowflake;
	enrolled_at: string | null;
	completed_at: string | null;
	claimed_at: string | null;
	claimed_tier?: number | null;
	last_stream_heartbeat_at?: string | null;
	stream_progress_seconds?: string;
	dismissed_quest_content?: number;
	progress: Record<string, QuestTaskProgress>;
}

export interface QuestData {
	id: Snowflake;
	config: QuestConfig;
	user_status: QuestUserStatus | null;
	targeted_content: number;
	preview: boolean;
	traffic_metadata_sealed?: string | null;
}

export interface ClaimRewardPayload {
	platform: number;
	location: number;
	is_targeted: boolean;
	metadata_sealed: string | null;
	traffic_metadata_sealed: string | null;
}

export interface ClaimRewardApiResponse {
	claimed_at?: string | null;
	entitlements?: Array<{
		sku_id?: string;
		tenant_metadata?: unknown;
		consumed?: boolean;
	}>;
	errors?: unknown[];
}

export interface CaptchaChallengeInfo {
	service?: string;
	captchaKey?: string;
	sitekey?: string;
	sessionId?: string;
	userFlow?: string;
}

export interface ClaimRewardOutcome {
	ok: boolean;
	status: 'claimed' | 'already_claimed' | 'captcha_required' | 'verification_required' | 'rate_limited' | 'failed';
	httpStatus?: number;
	claimedAt?: string | null;
	entitlementsCount?: number;
	retryAfter?: number;
	captcha?: CaptchaChallengeInfo;
	error?: string;
	raw?: unknown;
}

export interface BalanceInfo {
	balance: number;
}

const CLAIM_SUBMIT_TIMEOUT_MS = 60_000;
const DISCORD_QUEST_URL = 'https://discord.com/quest-home';
const USER_AGENT =
	'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/1.0.9271 Chrome/138.0.7204.251 Electron/37.6.0 Safari/537.36';
const ACCEPT_LANGUAGE = 'vi,en-US;q=0.9';

const CLIENT_PROPS = {
	os: 'Windows',
	browser: 'Discord Client',
	release_channel: 'stable',
	client_version: '1.0.9271',
	os_version: '10.0.19045',
	os_arch: 'x64',
	app_arch: 'x64',
	system_locale: 'en-US',
	has_client_mods: false,
	client_launch_id: randomUUID(),
	browser_user_agent: USER_AGENT,
	browser_version: '37.6.0',
	os_sdk_version: '19045',
	client_build_number: 641706,
	native_build_number: 72186,
	client_event_source: null,
	launch_signature: randomUUID(),
	client_heartbeat_session_id: randomUUID(),
	client_app_state: 'focused',
};

const INSTALLATION_ID = randomUUID();
const cookieJar = new Map<string, string>();
let clientFingerprint: string | null = null;
let sessionInitPromise: Promise<void> | null = null;

function updateCookiesFromResponse(res: ResponseLike) {
	try {
		const hdrs: any = res.headers;
		const setCookies: string[] =
			typeof hdrs?.getSetCookie === 'function'
				? hdrs.getSetCookie()
				: typeof hdrs?.get === 'function' && hdrs.get('set-cookie')
				? [hdrs.get('set-cookie')]
				: [];
		for (const raw of setCookies) {
			const firstPart = raw.split(';')[0];
			const eqIdx = firstPart.indexOf('=');
			if (eqIdx > 0) {
				const name = firstPart.slice(0, eqIdx).trim();
				const val = firstPart.slice(eqIdx + 1).trim();
				if (name) cookieJar.set(name, val);
			}
		}
	} catch {}
}

function buildCookieHeader(): string {
	return Array.from(cookieJar.entries())
		.map(([k, v]) => `${k}=${v}`)
		.join('; ');
}

export function setProxy(proxyUrl?: string | null): string | null {
	const normalized = normalizeProxyUrl(proxyUrl) ?? null;
	if (normalized !== activeProxyUrl) {
		activeProxyUrl = normalized;
		cachedProxyAgent = null;
		cachedProxyUrl = null;
		clientFingerprint = null;
		cookieJar.clear();
	}
	return activeProxyUrl;
}

export async function fetchWithProxyTransport(
	url: string,
	init: RequestInit = {},
	proxyUrl: string | null = activeProxyUrl
): Promise<ResponseLike> {
	const dispatcher = proxyUrl ? getActiveDispatcher() : customUndiciAgent;
	return undiciFetch(url, {
		...init,
		dispatcher,
	} as any) as unknown as ResponseLike;
}

export async function ensureClientSession(): Promise<void> {
	if (clientFingerprint && cookieJar.size > 0) return;
	if (sessionInitPromise) return sessionInitPromise;

	sessionInitPromise = (async () => {
		try {
			const res = await fetchWithProxyTransport(
				'https://discord.com/api/v9/experiments',
				{
					method: 'GET',
					headers: {
						'User-Agent': USER_AGENT,
						Accept: '*/*',
						'Accept-Language': ACCEPT_LANGUAGE,
						'X-Super-Properties': Buffer.from(JSON.stringify(CLIENT_PROPS)).toString('base64'),
						'X-Installation-ID': INSTALLATION_ID,
					},
				},
				activeProxyUrl
			);
			updateCookiesFromResponse(res);
			if ((res as any).ok) {
				const data = (await res.json()) as { fingerprint?: string };
				if (data?.fingerprint) clientFingerprint = data.fingerprint;
			}
		} catch (err: any) {
			console.warn('[Session] Không lấy được /experiments:', err?.message ?? err);
		} finally {
			sessionInitPromise = null;
		}
	})();

	return sessionInitPromise;
}

export function buildClientHeaders(token: string, userAgent: string = USER_AGENT): Record<string, string> {
	const chromeVerMatch = userAgent.match(/Chrome\/(\d+)/);
	const chromeVer = chromeVerMatch ? chromeVerMatch[1] : '138';

	const headers: Record<string, string> = {
		Authorization: token,
		Accept: '*/*',
		'Accept-Language': ACCEPT_LANGUAGE,
		'Content-Type': 'application/json',
		'User-Agent': userAgent,
		Origin: 'https://discord.com',
		Pragma: 'no-cache',
		Priority: 'u=1, i',
		Referer: DISCORD_QUEST_URL,
		'Sec-CH-UA': `"Chromium";v="${chromeVer}", "Not(A:Brand";v="24", "Google Chrome";v="${chromeVer}"`,
		'Sec-CH-UA-Mobile': '?0',
		'Sec-CH-UA-Platform': '"Windows"',
		'Sec-Fetch-Dest': 'empty',
		'Sec-Fetch-Mode': 'cors',
		'Sec-Fetch-Site': 'same-origin',
		'X-Debug-Options': 'bugReporterEnabled',
		'X-Discord-Locale': 'en-US',
		'X-Discord-Timezone': 'Asia/Saigon',
		'X-Installation-ID': INSTALLATION_ID,
		'X-Super-Properties': Buffer.from(JSON.stringify(CLIENT_PROPS)).toString('base64'),
	};
	if (clientFingerprint) {
		headers['X-Fingerprint'] = clientFingerprint;
	}
	const cookieStr = buildCookieHeader();
	if (cookieStr) {
		headers['Cookie'] = cookieStr;
	}
	return headers;
}

export class Quest {
	private raw: QuestData;
	private constructor(raw: QuestData) {
		this.raw = raw;
	}

	static from(raw: QuestData): Quest {
		return new Quest(raw);
	}

	get id() {
		return this.raw.id;
	}
	get config() {
		return this.raw.config;
	}
	get userStatus() {
		return this.raw.user_status;
	}
	get preview() {
		return this.raw.preview;
	}
	get trafficMetadataSealed() {
		return this.raw.traffic_metadata_sealed ?? null;
	}

	isOrbReward(): boolean {
		return Boolean(this.config.rewards_config?.rewards?.some((r) => r.type === QuestRewardType.VIRTUAL_CURRENCY));
	}

	getClaimPlatform(): number {
		if (this.isOrbReward()) return QuestPlatform.CROSS_PLATFORM;
		const platforms = this.config.rewards_config?.platforms;
		if (Array.isArray(platforms) && platforms.length > 0 && typeof platforms[0] === 'number') {
			return platforms[0];
		}
		return QuestPlatform.CROSS_PLATFORM;
	}

	markClaimed(claimedAt: string | null | undefined) {
		if (!this.raw.user_status) return;
		this.raw.user_status = {
			...this.raw.user_status,
			claimed_at: claimedAt ?? new Date().toISOString(),
		};
	}

	isExpired(now: Date = new Date()): boolean {
		if (!this.raw.config?.expires_at) return false;
		return now.getTime() > new Date(this.raw.config.expires_at).getTime();
	}

	isCompleted(): boolean {
		return Boolean(this.userStatus?.completed_at);
	}

	isEnrolled(): boolean {
		return Boolean(this.userStatus?.enrolled_at);
	}

	isClaimed(): boolean {
		return Boolean(this.userStatus?.claimed_at);
	}

	refreshStatus(status: QuestData['user_status']) {
		this.raw.user_status = status;
	}

	private getTasks(): Record<string, QuestTask> | null {
		return (this.config.task_config_v2?.tasks ?? this.config.task_config?.tasks ?? null) as Record<string, QuestTask> | null;
	}

	detectTaskType(): TaskType | null {
		const tasks = this.getTasks();
		if (!tasks) return null;

		const priority = [
			TaskType.PLAY_ON_DESKTOP,
			TaskType.WATCH_VIDEO,
			TaskType.WATCH_VIDEO_ON_MOBILE,
			TaskType.STREAM_ON_DESKTOP,
			TaskType.PLAY_ACTIVITY,
			TaskType.PLAY_ON_XBOX,
			TaskType.PLAY_ON_PLAYSTATION,
		];
		return priority.find((t) => tasks[t] != null) ?? null;
	}

	getTarget(): number {
		const taskType = this.detectTaskType();
		if (!taskType) return 900;
		return this.getTasks()?.[taskType]?.target ?? 900;
	}

	getProgress(): number {
		const taskType = this.detectTaskType();
		if (!taskType) return 0;
		return this.userStatus?.progress?.[taskType]?.value ?? 0;
	}

	getRemaining(): number {
		return Math.max(0, this.getTarget() - this.getProgress());
	}

	getRewardLabel(): string {
		const rewards = this.config.rewards_config?.rewards;
		if (!rewards?.length) return 'Unknown';
		if (rewards[0].orb_quantity) return `${rewards[0].orb_quantity} Orbs`;
		return rewards[0].messages?.name ?? 'Unknown';
	}

	get name(): string {
		return this.config.messages.quest_name?.trim() || this.id;
	}
}

// Bản web cloud: định tuyến TOÀN BỘ request Discord qua proxy đang kích hoạt
async function patchedFetch(url: string, init: RequestInit): Promise<ResponseLike> {
	(init as any).dispatcher = activeProxyUrl ? getActiveDispatcher() : customUndiciAgent;

	if (init.headers) {
		const h = new Headers(init.headers as any);
		if (h.has('Authorization')) h.set('Authorization', h.get('Authorization')!.replace('Bot ', ''));
		const webOrigin = 'https://discord.com';
		h.set('origin', webOrigin);
		h.set('pragma', 'no-cache');
		h.set('priority', 'u=1, i');
		h.set('referer', url.includes('/quests') ? `${webOrigin}/quest-home` : `${webOrigin}/channels/@me`);

		if (!h.has('x-super-properties')) {
			h.set('x-super-properties', Buffer.from(JSON.stringify(CLIENT_PROPS)).toString('base64'));
		}
		h.set('User-Agent', USER_AGENT);
		if (!h.has('sec-ch-ua')) {
			h.set('sec-ch-ua', '"Chromium";v="138", "Not(A:Brand";v="24", "Google Chrome";v="138"');
		}
		if (url.includes('/claim-reward')) {
			init.signal = AbortSignal.timeout(CLAIM_SUBMIT_TIMEOUT_MS);
		}
		h.set('sec-ch-ua-mobile', '?0');
		if (!h.has('sec-ch-ua-platform')) {
			h.set('sec-ch-ua-platform', '"Windows"');
		}
		h.set('sec-fetch-dest', 'empty');
		h.set('sec-fetch-mode', 'cors');
		h.set('sec-fetch-site', 'same-origin');
		h.set('x-debug-options', 'bugReporterEnabled');
		h.set('x-discord-locale', 'en-US');
		h.set('x-discord-timezone', 'Asia/Saigon');
		h.set('x-installation-id', INSTALLATION_ID);
		if (clientFingerprint && !h.has('x-fingerprint')) {
			h.set('x-fingerprint', clientFingerprint);
		}
		const cookieStr = buildCookieHeader();
		if (cookieStr && !h.has('cookie')) {
			h.set('cookie', cookieStr);
		}
		init.headers = h;
	}

	const res = await DefaultRestOptions.makeRequest(url, init);
	updateCookiesFromResponse(res);
	return res;
}

const origSend = WebSocketShard.prototype.send;
WebSocketShard.prototype.send = async function (payload: GatewaySendPayload) {
	if (payload.op === GatewayOpcodes.Identify) {
		payload.d = {
			token: payload.d.token,
			properties: { ...CLIENT_PROPS, is_fast_connect: false, gateway_connect_reasons: 'AppSkeleton' },
			capabilities: 0,
			presence: payload.d.presence,
			compress: payload.d.compress,
			client_state: { guild_versions: {} },
		} as any;
	}
	return origSend.call(this, payload);
};

export interface DiscordLoginResult {
	ok: boolean;
	status: 'success' | 'mfa_required' | 'captcha_required' | 'failed';
	token?: string;
	userId?: string;
	ticket?: string;
	totp?: boolean;
	sms?: boolean;
	backup?: boolean;
	loginInstanceId?: string | null;
	error?: string;
}

function extractDiscordError(body: any, fallback: string): string {
	if (!body || typeof body !== 'object') return fallback;
	if (body.errors && typeof body.errors === 'object') {
		for (const field of ['login', 'password', 'code', 'ticket']) {
			const arr = body.errors?.[field]?._errors;
			if (Array.isArray(arr) && arr[0]?.message) {
				return `${field}: ${arr[0].message}`;
			}
		}
	}
	if (typeof body.message === 'string' && body.message) {
		return body.code ? `[${body.code}] ${body.message}` : body.message;
	}
	return fallback;
}

function buildAuthHeaders(): Record<string, string> {
	const base = buildClientHeaders('', USER_AGENT);
	delete base['Authorization'];
	base['Referer'] = 'https://discord.com/login';
	return base;
}

export async function loginDiscordAccount(login: string, password: string): Promise<DiscordLoginResult> {
	await ensureClientSession();

	const payload = {
		login: login.trim(),
		password,
		undelete: false,
		login_source: null,
		gift_code_sku_id: null,
	};

	const res = await fetchWithProxyTransport(
		'https://discord.com/api/v9/auth/login',
		{
			method: 'POST',
			headers: buildAuthHeaders(),
			body: JSON.stringify(payload),
		},
		activeProxyUrl
	);
	updateCookiesFromResponse(res);

	let body: any = null;
	try {
		body = await res.json();
	} catch {}

	if ((res as any).ok && body) {
		if (body.token) {
			return { ok: true, status: 'success', token: body.token, userId: body.user_id };
		}
		if (body.mfa && body.ticket) {
			return {
				ok: false,
				status: 'mfa_required',
				ticket: body.ticket,
				totp: Boolean(body.totp),
				sms: Boolean(body.sms),
				backup: Boolean(body.backup),
				loginInstanceId: body.login_instance_id ?? null,
				userId: body.user_id,
			};
		}
		return { ok: false, status: 'failed', error: 'Discord không trả về token sau khi đăng nhập' };
	}

	if (body && body.captcha_key) {
		return {
			ok: false,
			status: 'captcha_required',
			error: 'Discord yêu cầu xác minh CAPTCHA khi đăng nhập — vui lòng đăng nhập trên Discord chính thức rồi nhập token thủ công.',
		};
	}

	return {
		ok: false,
		status: 'failed',
		error: extractDiscordError(body, `HTTP ${(res as any).status || 400}`),
	};
}

export async function sendDiscordMfaSms(ticket: string): Promise<{ ok: boolean; phone?: string; error?: string }> {
	await ensureClientSession();
	const res = await fetchWithProxyTransport(
		'https://discord.com/api/v9/auth/mfa/sms/send',
		{
			method: 'POST',
			headers: buildAuthHeaders(),
			body: JSON.stringify({ ticket }),
		},
		activeProxyUrl
	);
	updateCookiesFromResponse(res);

	let body: any = null;
	try {
		body = await res.json();
	} catch {}

	if ((res as any).ok) {
		return { ok: true, phone: body?.phone || undefined };
	}

	console.error(`[sendDiscordMfaSms Error] HTTP ${(res as any).status}:`, JSON.stringify(body));
	return {
		ok: false,
		error: extractDiscordError(body, `Không gửi được mã SMS (HTTP ${(res as any).status || 400})`),
	};
}

export async function submitDiscordMfa(params: {
	code: string;
	ticket: string;
	mfaType?: 'totp' | 'sms' | 'backup';
	loginInstanceId?: string | null;
}): Promise<DiscordLoginResult> {
	await ensureClientSession();
	const mfaType = params.mfaType || 'totp';
	const res = await fetchWithProxyTransport(
		`https://discord.com/api/v9/auth/mfa/${mfaType}`,
		{
			method: 'POST',
			headers: buildAuthHeaders(),
			body: JSON.stringify({
				code: params.code.trim(),
				ticket: params.ticket,
				login_source: null,
				gift_code_sku_id: null,
				login_instance_id: params.loginInstanceId ?? null,
			}),
		},
		activeProxyUrl
	);
	updateCookiesFromResponse(res);

	let body: any = null;
	try {
		body = await res.json();
	} catch {}

	if ((res as any).ok && body?.token) {
		return { ok: true, status: 'success', token: body.token };
	}

	return {
		ok: false,
		status: 'failed',
		error: extractDiscordError(body, `Xác thực 2FA thất bại (HTTP ${(res as any).status || 400})`),
	};
}

export class HieuTool extends Client {
	public quests: QuestStore | null = null;
	public ws: WebSocketManager;
	private rawToken: string;
	private claimQueue: Promise<any> = Promise.resolve();

	constructor(token: string) {
		const rest = new REST({
			version: '9',
			makeRequest: patchedFetch,
			retries: 2,
			timeout: 15_000,
			rejectOnRateLimit: () => true,
		}).setToken(token);
		const gw = new WebSocketManager({ token, intents: 0, rest });
		gw.fetchGatewayInformation = (): Promise<APIGatewayBotInfo> =>
			Promise.resolve({
				url: 'wss://gateway.discord.gg',
				shards: 1,
				session_start_limit: { total: 1000, remaining: 1000, reset_after: 14_400_000, max_concurrency: 1 },
			});
		super({ rest, gateway: gw });
		this.ws = gw;
		this.rawToken = token;
	}

	start() {
		return this.ws.connect();
	}

	async loadQuests(): Promise<QuestStore> {
		const res = (await this.rest.get('/quests/@me')) as any;
		const rawList = Array.isArray(res) ? res : Array.isArray(res?.quests) ? res.quests : [];
		this.quests = new QuestStore(
			this,
			rawList.map((q: any) => Quest.from(q))
		);
		return this.quests;
	}

	async getBalance(): Promise<BalanceInfo> {
		return this.rest.get('/users/@me/virtual-currency/balance') as Promise<BalanceInfo>;
	}

	async claimReward(
		questId: string,
		quest?: Quest | null,
		location: number = QUEST_LOCATION_HOME_DESKTOP
	): Promise<ClaimRewardOutcome> {
		if (quest?.isClaimed()) {
			return { ok: true, status: 'already_claimed', claimedAt: quest.userStatus?.claimed_at ?? null };
		}

		const task = this.claimQueue.then(async () => {
			try {
				await ensureClientSession();
				return await this.claimRewardOnce(questId, quest, location);
			} finally {
				await new Promise((r) => setTimeout(r, 1000));
			}
		});
		this.claimQueue = task.catch(() => {});
		return task;
	}

	private async claimRewardOnce(
		questId: string,
		quest?: Quest | null,
		location: number = QUEST_LOCATION_HOME_DESKTOP
	): Promise<ClaimRewardOutcome> {
		const payload = buildClaimRewardPayload(quest, location);
		const headers = buildClientHeaders(this.rawToken, USER_AGENT);
		try {
			const res = (await this.rest.post(`/quests/${questId}/claim-reward`, {
				body: payload,
				headers,
				auth: false,
			})) as ClaimRewardApiResponse;
			return evaluateClaimResponse(res);
		} catch (err: any) {
			console.error(
				`[claimRewardOnce Error] [${quest?.name || questId}] HTTP ${err?.status || err?.statusCode}:`,
				JSON.stringify(err?.rawError || err?.body || err?.message || err)
			);
			return classifyClaimError(err);
		}
	}
}

export function checkRateLimit(errOrRes: any): { isRateLimited: boolean; retryAfter: number } {
	if (!errOrRes) return { isRateLimited: false, retryAfter: 0 };
	if (typeof errOrRes === 'object') {
		const msg = String(errOrRes.message || errOrRes.rawError?.message || errOrRes.error?.message || '').toLowerCase();
		const code = errOrRes.status || errOrRes.statusCode || errOrRes.code;
		if (msg.includes('rate limited') || code === 429) {
			const retry = Math.ceil(
				errOrRes.retry_after ||
					errOrRes.retryAfter ||
					errOrRes.rawError?.retry_after ||
					(errOrRes.timeToReset ? errOrRes.timeToReset / 1000 : 60)
			);
			return { isRateLimited: true, retryAfter: retry };
		}
	}
	return { isRateLimited: false, retryAfter: 0 };
}

export function buildClaimRewardPayload(
	quest?: Quest | null,
	location: number = QUEST_LOCATION_HOME_DESKTOP
): ClaimRewardPayload {
	return {
		platform: quest ? quest.getClaimPlatform() : QuestPlatform.CROSS_PLATFORM,
		location,
		is_targeted: false,
		metadata_sealed: null,
		traffic_metadata_sealed: quest?.trafficMetadataSealed ?? null,
	};
}

export function evaluateClaimResponse(res: ClaimRewardApiResponse | null | undefined): ClaimRewardOutcome {
	if (!res || typeof res !== 'object') {
		return { ok: false, status: 'failed', error: 'Empty response from /claim-reward', raw: res };
	}
	const errors = Array.isArray(res.errors) ? res.errors : [];
	if (errors.length > 0) {
		return {
			ok: false,
			status: 'failed',
			error: `Discord returned claim errors: ${JSON.stringify(errors)}`,
			raw: res,
		};
	}
	return {
		ok: true,
		status: 'claimed',
		claimedAt: res.claimed_at ?? null,
		entitlementsCount: Array.isArray(res.entitlements) ? res.entitlements.length : 0,
		raw: res,
	};
}

export function classifyClaimError(err: any): ClaimRewardOutcome {
	const httpStatus = err?.status ?? err?.statusCode ?? err?.rawError?.status;
	const body = err?.rawError ?? err?.body ?? err;

	const rl = checkRateLimit(err);
	if (rl.isRateLimited) {
		return {
			ok: false,
			status: 'rate_limited',
			httpStatus: 429,
			retryAfter: rl.retryAfter,
			error: `Rate limited (${rl.retryAfter}s)`,
			raw: body,
		};
	}

	if (body && typeof body === 'object' && body.captcha_key) {
		return {
			ok: false,
			status: 'captcha_required',
			httpStatus: httpStatus ?? 400,
			captcha: {
				service: body.captcha_service,
				captchaKey: Array.isArray(body.captcha_key) ? body.captcha_key[0] : body.captcha_key,
				sitekey: body.captcha_sitekey,
				sessionId: body.captcha_session_id,
				userFlow: body.user_flow,
			},
			error: `Discord yêu cầu xác minh CAPTCHA (${body.captcha_service || 'hcaptcha'}) — vui lòng nhận quà thủ công trong ứng dụng Discord.`,
			raw: body,
		};
	}

	const msg = String(body?.message || err?.message || 'Unknown claim error');
	const code = body?.code ?? err?.code;
	if (
		code === 40002 ||
		msg.toLowerCase().includes('verify your account') ||
		msg.toLowerCase().includes('verified email')
	) {
		return {
			ok: false,
			status: 'verification_required',
			httpStatus,
			error: `Tài khoản cần xác minh email trước khi nhận quà (${msg})`,
			raw: body,
		};
	}

	return {
		ok: false,
		status: 'failed',
		httpStatus,
		error: code ? `[${code}] ${msg}` : msg,
		raw: body,
	};
}

export class QuestStore {
	private pool: Map<string, Quest> = new Map();
	private engine: HieuTool;

	constructor(engine: HieuTool, list: Quest[] = []) {
		this.engine = engine;
		list.forEach((q) => this.pool.set(q.id, q));
	}

	[Symbol.iterator]() {
		return this.pool.values();
	}
	get count() {
		return this.pool.size;
	}
	all(): Quest[] {
		return Array.from(this.pool.values());
	}
	find(id: string): Quest | undefined {
		return this.pool.get(id);
	}

	pending(): Quest[] {
		return this.all().filter((q) => {
			if (q.id === '1412491570820812933' || q.isCompleted() || q.isExpired()) return false;
			const tt = q.detectTaskType();
			return tt !== null && tt !== TaskType.PLAY_ACTIVITY;
		});
	}

	claimable(): Quest[] {
		return this.all().filter((q) => q.isCompleted() && !q.isClaimed());
	}

	async enroll(questId: string, location: number = QUEST_LOCATION_HOME_DESKTOP): Promise<void> {
		const quest = this.find(questId);
		const res = (await this.engine.rest.post(`/quests/${questId}/enroll`, {
			body: {
				location,
				is_targeted: false,
				metadata_sealed: null,
				traffic_metadata_sealed: quest?.trafficMetadataSealed ?? null,
			},
		})) as any;
		const status = res?.user_status || res;
		if (status) quest?.refreshStatus(status);
	}

	async grabReward(questId: string, location: number = QUEST_LOCATION_HOME_DESKTOP): Promise<ClaimRewardOutcome> {
		const quest = this.find(questId);
		if (quest?.isClaimed()) {
			return {
				ok: true,
				status: 'already_claimed',
				claimedAt: quest.userStatus?.claimed_at ?? null,
			};
		}
		const outcome = await this.engine.claimReward(questId, quest, location);
		if (outcome.ok) {
			quest?.markClaimed(outcome.claimedAt);
		}
		return outcome;
	}

	private sleep(ms: number): Promise<void> {
		return new Promise((r) => setTimeout(r, ms));
	}

	async execute(
		quest: Quest,
		onProgress?: (done: number, target: number) => void,
		onRateLimit?: (retryAfter: number, message: string) => void,
		shouldAbort?: () => boolean,
		onClaiming?: () => void
	): Promise<ClaimRewardOutcome | null> {
		const taskType = quest.detectTaskType();
		if ((!taskType || taskType === TaskType.PLAY_ACTIVITY) && !quest.isCompleted()) return null;
		if (shouldAbort?.()) return null;

		if (!quest.isCompleted()) {
			if (!quest.isEnrolled()) {
				try {
					const enrollPromise = this.enroll(quest.id);
					const timeoutPromise = new Promise((_, reject) =>
						setTimeout(() => reject(new Error('Enroll timeout')), 5000)
					);
					await Promise.race([enrollPromise, timeoutPromise]);
				} catch (e) {
					const rl = checkRateLimit(e);
					if (rl.isRateLimited && onRateLimit) {
						onRateLimit(rl.retryAfter, `Rate Limit ở bước đăng ký (${rl.retryAfter}s)`);
					}
				}
				if (!quest.isEnrolled()) {
					return {
						ok: false,
						status: 'failed',
						error: 'Không thể tự động enroll (nhận nhiệm vụ) trên Discord, bỏ qua quest này',
					};
				}
			}
			if (shouldAbort?.()) return null;

			const target = quest.getTarget();
			let done = quest.getProgress();
			if (onProgress) onProgress(done, target);

			if (taskType === TaskType.WATCH_VIDEO || taskType === TaskType.WATCH_VIDEO_ON_MOBILE) {
				let finished = false;
				while (true) {
					if (shouldAbort?.()) break;
					const next = done + 7;
					try {
						const res = (await this.engine.rest.post(`/quests/${quest.id}/video-progress`, {
							body: { timestamp: Math.min(target, next + Math.random()) },
						})) as any;
						if (res) {
							const rl = checkRateLimit(res);
							if (rl.isRateLimited && onRateLimit) {
								onRateLimit(rl.retryAfter, `Rate Limit ở tiến độ Video (${rl.retryAfter}s)`);
							}
							finished = Boolean(res.completed_at || res.user_status?.completed_at);
							const statusPayload = res.user_status || (res.completed_at !== undefined ? res : null);
							if (statusPayload) quest.refreshStatus(statusPayload);
						}
					} catch (e) {
						const rl = checkRateLimit(e);
						if (rl.isRateLimited && onRateLimit) {
							onRateLimit(rl.retryAfter, `Rate Limit ở tiến độ Video (${rl.retryAfter}s)`);
						}
					}
					done = Math.min(target, next);
					if (onProgress) onProgress(done, target);
					if (done >= target || finished) break;
					await this.sleep(7000);
				}
				if (!finished && !shouldAbort?.()) {
					try {
						const res = (await this.engine.rest.post(`/quests/${quest.id}/video-progress`, {
							body: { timestamp: target },
						})) as any;
						if (res) {
							const statusPayload = res.user_status || (res.completed_at !== undefined ? res : null);
							if (statusPayload) quest.refreshStatus(statusPayload);
						}
					} catch (e) {
						const rl = checkRateLimit(e);
						if (rl.isRateLimited && onRateLimit) {
							onRateLimit(rl.retryAfter, `Rate Limit ở hoàn tất Video (${rl.retryAfter}s)`);
						}
					}
				}
			} else if (taskType) {
				const taskDef = (quest.config.task_config_v2?.tasks ?? quest.config.task_config?.tasks)?.[taskType] as any;
				const appId = taskDef?.applications?.[0]?.id ?? quest.config.application.id;
				while (!quest.isCompleted()) {
					if (shouldAbort?.()) break;
					try {
						const res = (await this.engine.rest.post(`/quests/${quest.id}/heartbeat`, {
							body: { application_id: appId, terminal: false },
						})) as any;
						if (res) {
							const rl = checkRateLimit(res);
							if (rl.isRateLimited && onRateLimit) {
								onRateLimit(rl.retryAfter, `Rate Limit ở Heartbeat (${rl.retryAfter}s)`);
							}
							quest.refreshStatus(res.user_status || res);
						}
						const currentProgress = quest.getProgress();
						if (onProgress) onProgress(currentProgress, target);
					} catch (e) {
						const rl = checkRateLimit(e);
						if (rl.isRateLimited && onRateLimit) {
							onRateLimit(rl.retryAfter, `Rate Limit ở Heartbeat (${rl.retryAfter}s)`);
						}
					}
					if (quest.isCompleted()) break;
					await this.sleep(30_000);
				}
				if (!shouldAbort?.()) {
					try {
						const res = (await this.engine.rest.post(`/quests/${quest.id}/heartbeat`, {
							body: { application_id: appId, terminal: true },
						})) as any;
						if (res) quest.refreshStatus(res.user_status || res);
						if (onProgress) onProgress(target, target);
					} catch {}
				}
			}
		} else {
			const target = quest.getTarget();
			if (onProgress) onProgress(target, target);
		}

		if (shouldAbort?.()) return null;

		if (!quest.isCompleted()) {
			try {
				await this.engine.loadQuests();
				const refreshed = this.engine.quests?.find(quest.id);
				if (refreshed?.userStatus) {
					quest.refreshStatus(refreshed.userStatus);
				}
			} catch {}
		}

		if (!quest.isCompleted()) {
			return {
				ok: false,
				status: 'failed',
				error: 'Quest chưa hoàn thành trên server Discord (completed=false)',
			};
		}

		if (onClaiming) onClaiming();
		const claimOutcome = await this.grabReward(quest.id);
		if (claimOutcome.status === 'rate_limited' && onRateLimit) {
			onRateLimit(claimOutcome.retryAfter ?? 60, `Rate Limit ở bước Nhận quà (${claimOutcome.retryAfter ?? 60}s)`);
		}
		return claimOutcome;
	}
}
