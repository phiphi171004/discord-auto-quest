import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { Client, APIGatewayBotInfo } from '@discordjs/core';
import type { RequestInit } from 'undici';
import { REST, ResponseLike } from '@discordjs/rest';
import { WebSocketManager, WebSocketShard } from '@discordjs/ws';
import { GatewaySendPayload, GatewayOpcodes } from 'discord-api-types/v10';
import { Impit } from 'impit';
import {
	NoneCap,
	SolveFailedError,
	InsufficientCreditsError,
	KeyCreditLimitError,
	AuthenticationError,
	PermissionError,
} from 'nonecap';

// Discord đối chiếu TLS/HTTP2 fingerprint của request claim với client thật. undici
// không giống Chromium nên token captcha bị từ chối (10008). Impit giả lập Chrome.
function createHttpClient(proxyUrl: string | null): Impit {
	return new Impit({
		browser: 'chrome',
		proxyUrl: proxyUrl ?? undefined,
		timeout: 30_000,
		followRedirects: false,
	});
}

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

function isLocalProxy(proxyUrl: string): boolean {
	try {
		const u = new URL(proxyUrl);
		return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
	} catch {
		return false;
	}
}

let activeProxyUrl: string | null =
	normalizeProxyUrl(process.env.PROXY || process.env.HTTP_PROXY || process.env.HTTPS_PROXY) ?? null;
const httpClientCache = new Map<string, Impit>();

export interface EngineUserContext {
	proxyUrl: string | null;
	nonecapKeys: NonecapKeyEntry[];
	nonecapCursor: number;
	onLog?: (message: string, type: 'info' | 'warn' | 'error') => void;
	onNonecapChange?: () => void;
}

const engineContext = new AsyncLocalStorage<EngineUserContext>();

export function runWithEngineContext<T>(ctx: EngineUserContext, fn: () => T): T {
	return engineContext.run(ctx, fn);
}

export function getProxy(): string | null {
	const store = engineContext.getStore();
	return store ? store.proxyUrl : activeProxyUrl;
}

function getHttpClient(proxyUrl: string | null): Impit {
	const key = proxyUrl ?? '__direct__';
	const existing = httpClientCache.get(key);
	if (existing) return existing;
	const created = createHttpClient(proxyUrl);
	if (httpClientCache.size >= 32) {
		const oldestKey = httpClientCache.keys().next().value;
		if (oldestKey !== undefined) httpClientCache.delete(oldestKey);
	}
	httpClientCache.set(key, created);
	return created;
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

export const SUPPORTED_TASK_TYPES = new Set<TaskType>([
	TaskType.WATCH_VIDEO,
	TaskType.WATCH_VIDEO_ON_MOBILE,
	TaskType.PLAY_ON_DESKTOP,
]);

export function isSupportedTaskType(taskType: TaskType | null | undefined): taskType is TaskType {
	return Boolean(taskType && SUPPORTED_TASK_TYPES.has(taskType));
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
	rqdata?: string;
	rqtoken?: string;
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
const CLAIM_MAX_ATTEMPTS = 2;
const CAPTCHA_SOLVE_TIMEOUT_MS = 300_000;
const CAPTCHA_SOLVE_RETRY_PAUSE_MS = 1500;
const NONECAP_ME_TIMEOUT_MS = 20_000;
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
// Client thật lấy installation id từ /experiments (trường `installation`) và gửi lại
// trong header X-Installation-ID. UUID tạm chỉ dùng trước khi có giá trị thật.
let clientInstallationId: string | null = null;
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
	const store = engineContext.getStore();
	if (store) {
		store.proxyUrl = normalized;
		return store.proxyUrl;
	}
	if (normalized !== activeProxyUrl) {
		activeProxyUrl = normalized;
		clientFingerprint = null;
		clientInstallationId = null;
		cookieJar.clear();
	}
	return activeProxyUrl;
}

export async function fetchWithProxyTransport(
	url: string,
	init: RequestInit = {},
	proxyUrl: string | null = getProxy()
): Promise<ResponseLike> {
	const client = getHttpClient(proxyUrl);
	// Impit không dùng dispatcher của undici.
	const { dispatcher: _dispatcher, ...rest } = init as Record<string, unknown>;
	return (await client.fetch(url, rest as any)) as unknown as ResponseLike;
}

export async function ensureClientSession(): Promise<void> {
	// fingerprint + installation là danh tính client; cookie chỉ là phần thêm.
	// Không refetch chỉ vì thiếu cookie, tránh đổi installation giữa các request.
	if (clientFingerprint && clientInstallationId) return;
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
				getProxy()
			);
			updateCookiesFromResponse(res);
			if ((res as any).ok) {
				const data = (await res.json()) as { fingerprint?: string; installation?: string };
				if (data?.fingerprint) clientFingerprint = data.fingerprint;
				if (data?.installation) clientInstallationId = data.installation;
			}
			console.log(
				`[Session] /experiments ok=${(res as any).ok} fingerprint=${clientFingerprint ? 'yes' : 'no'} installation=${clientInstallationId ? 'yes' : 'no'} cookies=${Array.from(cookieJar.keys()).join(',') || 'none'}`
			);
		} catch (err: any) {
			console.warn('[Session] Không lấy được /experiments:', err?.message ?? err);
		} finally {
			sessionInitPromise = null;
		}
	})();

	return sessionInitPromise;
}

// Challenge captcha của lần claim bị chặn, để gắn lại X-Captcha-* khi replay request.
interface PendingCaptchaChallenge {
	key: string;
	rqtoken?: string;
	sessionId?: string;
	userAgent?: string;
}

export function buildClientHeaders(
	token: string,
	userAgent: string = USER_AGENT,
	captcha?: PendingCaptchaChallenge
): Record<string, string> {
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
		'X-Installation-ID': clientInstallationId ?? INSTALLATION_ID,
		'X-Super-Properties': Buffer.from(JSON.stringify(CLIENT_PROPS)).toString('base64'),
	};
	if (clientFingerprint) {
		headers['X-Fingerprint'] = clientFingerprint;
	}
	const cookieStr = buildCookieHeader();
	if (cookieStr) {
		headers['Cookie'] = cookieStr;
	}
	if (captcha?.key) {
		headers['X-Captcha-Key'] = captcha.key;
		if (captcha.rqtoken) headers['X-Captcha-Rqtoken'] = captcha.rqtoken;
		if (captcha.sessionId) headers['X-Captcha-Session-Id'] = captcha.sessionId;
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
		h.set('x-installation-id', clientInstallationId ?? INSTALLATION_ID);
		if (clientFingerprint && !h.has('x-fingerprint')) {
			h.set('x-fingerprint', clientFingerprint);
		}
		const cookieStr = buildCookieHeader();
		if (cookieStr && !h.has('cookie')) {
			h.set('cookie', cookieStr);
		}
		init.headers = h;
	}

	const res = await fetchWithProxyTransport(url, init, getProxy());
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

function buildAuthHeaders(captcha?: PendingCaptchaChallenge): Record<string, string> {
	const base = buildClientHeaders('', USER_AGENT, captcha);
	delete base['Authorization'];
	base['Referer'] = 'https://discord.com/login';
	return base;
}

export interface CaptchaSolveResult {
	token: string;
	respKey: string | null;
	userAgent: string;
}

export type NonecapKeyStatus = 'active' | 'exhausted' | 'invalid';

export interface NonecapKeyEntry {
	key: string;
	status: NonecapKeyStatus;
	usedCount: number;
	creditsBalance?: number | null;
	planName?: string | null;
	dailySolves?: number | null;
	remainingToday?: number | null;
	email?: string | null;
	lastError?: string | null;
	updatedAt?: string | null;
}

export interface NonecapKeyCheck {
	ok: boolean;
	status: NonecapKeyStatus;
	creditsBalance: number | null;
	email: string | null;
	planName: string | null;
	dailySolves: number | null;
	remainingToday: number | null;
	error?: string;
}

let nonecapKeyPool: NonecapKeyEntry[] = [];
let nonecapRotationCursor = 0;
let engineLogHandler: ((message: string, type: 'info' | 'warn' | 'error') => void) | null = null;
let nonecapPoolChangeListener: (() => void) | null = null;

export function onEngineLog(handler: ((message: string, type: 'info' | 'warn' | 'error') => void) | null) {
	engineLogHandler = handler;
}

export function onNonecapPoolChange(listener: (() => void) | null) {
	nonecapPoolChangeListener = listener;
}

function notifyNonecapPoolChange() {
	const cb = engineContext.getStore()?.onNonecapChange ?? nonecapPoolChangeListener;
	if (!cb) return;
	try {
		cb();
	} catch {}
}

function engineLog(message: string, type: 'info' | 'warn' | 'error' = 'info') {
	const cb = engineContext.getStore()?.onLog ?? engineLogHandler;
	if (!cb) return;
	try {
		cb(message, type);
	} catch {}
}

function normalizeNonecapEntries(entries: NonecapKeyEntry[]): NonecapKeyEntry[] {
	return entries
		.map(
			(e): NonecapKeyEntry => ({
				key: String(e.key || '').trim(),
				status: (e.status === 'exhausted' || e.status === 'invalid' ? e.status : 'active') as NonecapKeyStatus,
				usedCount: Number(e.usedCount) || 0,
				creditsBalance: e.creditsBalance ?? null,
				planName: e.planName ?? null,
				dailySolves: e.dailySolves ?? null,
				remainingToday: e.remainingToday ?? null,
				email: e.email ?? null,
				lastError: e.lastError ?? null,
				updatedAt: e.updatedAt ?? null,
			})
		)
		.filter((e) => Boolean(e.key));
}

export function getNonecapKeyPool(): NonecapKeyEntry[] {
	const list = engineContext.getStore()?.nonecapKeys ?? nonecapKeyPool;
	return list.map((e) => ({ ...e }));
}

export function setNonecapKeyPool(entries: NonecapKeyEntry[]) {
	const normalized = normalizeNonecapEntries(entries);
	const store = engineContext.getStore();
	if (store) {
		store.nonecapKeys = normalized;
		if (store.nonecapCursor >= store.nonecapKeys.length) store.nonecapCursor = 0;
		return;
	}
	nonecapKeyPool = normalized;
	if (nonecapRotationCursor >= nonecapKeyPool.length) nonecapRotationCursor = 0;
}

export function hasNonecapKey(): boolean {
	const store = engineContext.getStore();
	if (store) {
		return store.nonecapKeys.some((e) => e.status === 'active');
	}
	return Boolean((process.env.NONECAP_KEY || '').trim()) || nonecapKeyPool.some((e) => e.status === 'active');
}

export function maskNonecapKey(key: string): string {
	const trimmed = String(key || '').trim();
	if (trimmed.length <= 12) return '***';
	return `${trimmed.slice(0, 10)}...${trimmed.slice(-4)}`;
}

export function isQuotaExhaustedError(err: any): boolean {
	if (!err) return false;
	if (err instanceof InsufficientCreditsError || err instanceof KeyCreditLimitError) return true;
	if (err?.status === 402) return true;
	const code = String(err?.code || '').toLowerCase();
	if (code === 'insufficient_credits' || code === 'key_credit_limit_exceeded' || code === 'ext_daily_limit') return true;
	const msg = String(err?.message || '').toLowerCase();
	return (
		msg.includes('insufficient') ||
		msg.includes('credit limit') ||
		msg.includes('out of credits') ||
		msg.includes('quota') ||
		msg.includes('daily limit')
	);
}

export function isInvalidKeyError(err: any): boolean {
	if (!err) return false;
	if (err instanceof AuthenticationError || err instanceof PermissionError) return true;
	if (err?.status === 401 || err?.status === 403) return true;
	const code = String(err?.code || '').toLowerCase();
	if (code === 'account_locked' || code === 'unauthorized' || code === 'invalid_api_key') return true;
	const msg = String(err?.message || '').toLowerCase();
	return (
		msg.includes('invalid or revoked api key') || msg.includes('authentication') || msg.includes('account locked')
	);
}

export async function checkNonecapKey(key: string): Promise<NonecapKeyCheck> {
	const trimmed = String(key || '').trim();
	if (!trimmed) {
		return {
			ok: false,
			status: 'invalid',
			creditsBalance: null,
			email: null,
			planName: null,
			dailySolves: null,
			remainingToday: null,
			error: 'Key rỗng',
		};
	}
	try {
		const acc = await new NoneCap({ apiKey: trimmed }).me({ signal: AbortSignal.timeout(NONECAP_ME_TIMEOUT_MS) });
		return {
			ok: true,
			status: 'active',
			creditsBalance: typeof acc.credits_balance === 'number' ? acc.credits_balance : null,
			email: acc.email ?? null,
			planName: acc.plan?.name ?? null,
			dailySolves: acc.plan?.daily_solves ?? null,
			remainingToday: acc.plan?.remaining_today ?? null,
		};
	} catch (err: any) {
		const quota = isQuotaExhaustedError(err);
		const invalid = isInvalidKeyError(err);
		return {
			ok: false,
			// Lỗi mạng/không xác minh được không đủ căn cứ để đánh key là invalid: giữ active.
			status: quota ? 'exhausted' : invalid ? 'invalid' : 'active',
			creditsBalance: null,
			email: null,
			planName: null,
			dailySolves: null,
			remainingToday: null,
			error: err?.message || String(err),
		};
	}
}

export async function solveCaptcha(captcha: CaptchaChallengeInfo, nonecapKey: string): Promise<CaptchaSolveResult> {
	const sitekey = String(captcha.sitekey || '').trim();
	if (!sitekey) {
		throw new Error('Discord 400 không trả captcha_sitekey — không thể gửi NoneCap (thiếu sitekey)');
	}
	const nc = new NoneCap({ apiKey: nonecapKey });
	const type = captcha.service === 'hcaptcha_enterprise' ? 'hcaptcha_enterprise' : 'hcaptcha';
	const deadline = Date.now() + CAPTCHA_SOLVE_TIMEOUT_MS;
	const currentProxy = getProxy();
	const rawNonecapProxy =
		normalizeProxyUrl(process.env.NONECAP_PROXY) ||
		(currentProxy && !isLocalProxy(currentProxy) ? currentProxy : undefined);
	engineLog(
		`[NoneCap] Giải ${type} (sitekey=${sitekey}) qua proxy ${rawNonecapProxy ? maskProxyUrl(rawNonecapProxy) : 'không (IP NoneCap)'}`,
		'info'
	);

	let lastFailure: SolveFailedError | null = null;
	while (true) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) break;
		try {
			const solve = await nc.solve(
				{
					type,
					sitekey,
					url: DISCORD_QUEST_URL,
					...(captcha.rqdata ? { rqdata: captcha.rqdata } : {}),
					// NoneCap phải giải bằng đúng UA mà request claim sẽ gửi, nếu không Discord có thể từ chối token.
					user_agent: USER_AGENT,
					...(rawNonecapProxy ? { proxy: rawNonecapProxy } : {}),
				},
				{ signal: AbortSignal.timeout(remaining), timeout: remaining }
			);
			if (!solve.token) throw new Error(`NoneCap trả về solve ${solve.status} không có token`);
			return { token: solve.token, respKey: solve.resp_key ?? null, userAgent: solve.user_agent ?? USER_AGENT };
		} catch (err: any) {
			if (err instanceof SolveFailedError) {
				lastFailure = err;
				if (err.retryable && deadline - Date.now() > CAPTCHA_SOLVE_RETRY_PAUSE_MS) {
					await new Promise((resolve) => setTimeout(resolve, CAPTCHA_SOLVE_RETRY_PAUSE_MS));
					continue;
				}
				const detail = [err.solveCode, err.reason].filter(Boolean).join('/');
				throw new Error(`NoneCap giải hCaptcha thất bại: ${detail || err.message}`);
			}
			if (err?.name === 'TimeoutError' || err?.code === 'ABORT_ERR') {
				const detail = lastFailure ? `, solve cuối: ${lastFailure.solveCode}` : '';
				throw new Error(`NoneCap timeout sau ${CAPTCHA_SOLVE_TIMEOUT_MS / 1000} giây${detail}`);
			}
			throw err;
		}
	}
	throw new Error('NoneCap timeout, không có solve nào thành công');
}

export async function solveCaptchaWithPool(
	captcha: CaptchaChallengeInfo,
	fallbackKey?: string | null
): Promise<CaptchaSolveResult> {
	const store = engineContext.getStore();
	const pool = store ? store.nonecapKeys : nonecapKeyPool;
	const activeEntries = pool.filter((e) => e.status === 'active');

	// Pool rỗng: chỉ dùng env NONECAP_KEY khi không ở chế độ multi-user (không có store).
	if (activeEntries.length === 0) {
		if (pool.length > 0) {
			throw new Error('Tất cả NoneCap key trong danh sách đều đã hết quota hoặc bị lỗi');
		}
		const envKey = store ? '' : (fallbackKey || process.env.NONECAP_KEY || '').trim();
		if (!envKey) {
			throw new Error('Chưa cấu hình NoneCap API key nào');
		}
		return solveCaptcha(captcha, envKey);
	}

	const total = pool.length;
	const startCursor = store ? store.nonecapCursor : nonecapRotationCursor;
	const setCursor = (next: number) => {
		if (store) store.nonecapCursor = next;
		else nonecapRotationCursor = next;
	};
	let tried = 0;
	let lastErr: any = null;

	while (tried < total) {
		const idx = (startCursor + tried) % total;
		tried++;
		const entry = pool[idx];
		if (!entry || entry.status !== 'active') continue;

		engineLog(`[NoneCap] Dùng key #${idx + 1} (${maskNonecapKey(entry.key)}) để giải captcha...`, 'info');
		try {
			const result = await solveCaptcha(captcha, entry.key);
			entry.usedCount = (entry.usedCount || 0) + 1;
			entry.lastError = null;
			entry.updatedAt = new Date().toISOString();
			setCursor((idx + 1) % total);
			// Cập nhật ngầm số dư credit mới nhất từ /v1/me
			new NoneCap({ apiKey: entry.key })
				.me({ signal: AbortSignal.timeout(NONECAP_ME_TIMEOUT_MS) })
				.then((acc) => {
					entry.creditsBalance = typeof acc.credits_balance === 'number' ? acc.credits_balance : null;
					entry.email = acc.email ?? entry.email ?? null;
					entry.planName = acc.plan?.name ?? null;
					entry.dailySolves = acc.plan?.daily_solves ?? null;
					entry.remainingToday = acc.plan?.remaining_today ?? null;
					notifyNonecapPoolChange();
				})
				.catch(() => {});
			notifyNonecapPoolChange();
			return result;
		} catch (err: any) {
			lastErr = err;
			if (isQuotaExhaustedError(err)) {
				engineLog(`[NoneCap] Key #${idx + 1} (${maskNonecapKey(entry.key)}) hết quota -> chuyển key tiếp theo`, 'warn');
				entry.status = 'exhausted';
				entry.lastError = err?.message || 'Hết quota / credits';
				entry.updatedAt = new Date().toISOString();
				setCursor((idx + 1) % total);
				notifyNonecapPoolChange();
				continue;
			}
			if (isInvalidKeyError(err)) {
				engineLog(`[NoneCap] Key #${idx + 1} (${maskNonecapKey(entry.key)}) không hợp lệ -> chuyển key tiếp theo`, 'warn');
				entry.status = 'invalid';
				entry.lastError = err?.message || 'Key không hợp lệ hoặc bị khóa';
				entry.updatedAt = new Date().toISOString();
				setCursor((idx + 1) % total);
				notifyNonecapPoolChange();
				continue;
			}
			// Lỗi solve/mạng không phải do key -> dừng, không đốt các key còn lại.
			throw err;
		}
	}

	throw lastErr || new Error('Tất cả NoneCap key đều đã hết quota hoặc không hợp lệ');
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

	let pendingCaptcha: PendingCaptchaChallenge | undefined;
	for (let attempt = 1; attempt <= CLAIM_MAX_ATTEMPTS; attempt++) {
		const headers = buildAuthHeaders(pendingCaptcha);
		pendingCaptcha = undefined;

		const res = await fetchWithProxyTransport(
			'https://discord.com/api/v9/auth/login',
			{
				method: 'POST',
				headers,
				body: JSON.stringify(payload),
			},
			getProxy()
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
			if (attempt >= CLAIM_MAX_ATTEMPTS) {
				return { ok: false, status: 'captcha_required', error: 'Đăng nhập yêu cầu Captcha nhưng vượt quá số lần thử' };
			}
			if (!hasNonecapKey()) {
				return {
					ok: false,
					status: 'captcha_required',
					error: 'Discord yêu cầu CAPTCHA khi đăng nhập nhưng chưa có NoneCap key — hãy thêm key ở mục NoneCap, hoặc đăng nhập trên Discord chính thức rồi nhập token thủ công.',
				};
			}
			const challenge: CaptchaChallengeInfo = {
				service: body.captcha_service || 'hcaptcha',
				captchaKey: Array.isArray(body.captcha_key) ? body.captcha_key[0] : body.captcha_key,
				sitekey: body.captcha_sitekey,
				rqdata: body.captcha_rqdata,
				rqtoken: body.captcha_rqtoken,
				sessionId: body.captcha_session_id,
				userFlow: body.user_flow,
			};
			try {
				engineLog('[NoneCap] Đăng nhập bị chặn bởi hCaptcha — đang giải...', 'info');
				const solved = await solveCaptchaWithPool(challenge, process.env.NONECAP_KEY);
				pendingCaptcha = {
					key: solved.token,
					rqtoken: challenge.rqtoken,
					sessionId: challenge.sessionId,
					userAgent: solved.userAgent,
				};
				await new Promise((r) => setTimeout(r, 1000));
				continue;
			} catch (err: any) {
				return { ok: false, status: 'captcha_required', error: `Giải Captcha đăng nhập thất bại: ${err?.message || err}` };
			}
		}

		return {
			ok: false,
			status: 'failed',
			error: extractDiscordError(body, `HTTP ${(res as any).status || 400}`),
		};
	}

	return { ok: false, status: 'failed', error: 'Đăng nhập thất bại' };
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
		getProxy()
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
		getProxy()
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

// Hàng đợi claim dùng chung theo token để 2 HieuTool instance (farm runner và claim lẻ)
// không claim song song cùng một account / vượt concurrency NoneCap.
const claimQueues = new Map<string, Promise<unknown>>();

function enqueueTokenClaim<T>(token: string, task: () => Promise<T>): Promise<T> {
	const prev = claimQueues.get(token) ?? Promise.resolve();
	const run = prev.then(task);
	claimQueues.set(token, run.catch(() => undefined));
	return run;
}

export class HieuTool extends Client {
	public quests: QuestStore | null = null;
	public ws: WebSocketManager;
	private rawToken: string;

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
		// Lấy session (fingerprint/installation/cookies) trước khi đọc quest để
		// traffic_metadata_sealed và claim-reward cùng một danh tính client.
		await ensureClientSession();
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

		// Xếp hàng tuần tự: nhiều quest xong cùng lúc sẽ không đụng rate-limit Discord / concurrency NoneCap.
		return enqueueTokenClaim(this.rawToken, async () => {
			try {
				await ensureClientSession();
				return await this.runClaimRewardSerial(questId, quest, location);
			} finally {
				await new Promise((r) => setTimeout(r, 1000));
			}
		});
	}

	private async runClaimRewardSerial(
		questId: string,
		quest?: Quest | null,
		location: number = QUEST_LOCATION_HOME_DESKTOP
	): Promise<ClaimRewardOutcome> {
		let pendingCaptcha: PendingCaptchaChallenge | undefined;
		let attempt = 0;
		while (attempt < CLAIM_MAX_ATTEMPTS) {
			attempt++;
			const outcome = await this.claimRewardOnce(questId, quest, location, pendingCaptcha);
			pendingCaptcha = undefined;

			if (outcome.ok || outcome.status !== 'captcha_required') {
				return outcome;
			}
			if (!outcome.captcha) {
				outcome.error = `${outcome.error ?? 'Discord returned no captcha challenge'}: no usable challenge to solve`;
				return outcome;
			}
			if (!hasNonecapKey()) {
				return outcome;
			}
			if (attempt >= CLAIM_MAX_ATTEMPTS) {
				break;
			}

			engineLog(`[Claim] [${quest?.name || questId}] Lần claim ${attempt} bị chặn Captcha, đang giải...`, 'info');
			const solved = await this.solveChallenge(outcome.captcha, quest);
			if (!solved.ok || !solved.challenge) {
				return solved.outcome;
			}
			pendingCaptcha = solved.challenge;
			await new Promise((r) => setTimeout(r, 1000 + Math.random() * 1000));
		}

		return {
			ok: false,
			status: 'failed',
			error: `Đã thử nhận thưởng ${CLAIM_MAX_ATTEMPTS} lần nhưng không thành công do Captcha`,
		};
	}

	private async claimRewardOnce(
		questId: string,
		quest?: Quest | null,
		location: number = QUEST_LOCATION_HOME_DESKTOP,
		captcha?: PendingCaptchaChallenge
	): Promise<ClaimRewardOutcome> {
		const payload = buildClaimRewardPayload(quest, location);
		const headers = buildClientHeaders(this.rawToken, USER_AGENT, captcha);
		const sealed = payload.traffic_metadata_sealed;
		const cookieHeader = buildCookieHeader();
		engineLog(
			`[Claim] [${quest?.name || questId}] attempt traffic=${sealed ? sealed.length : 0} fingerprint=${headers['X-Fingerprint'] ? 'yes' : 'no'} installation=${String(headers['X-Installation-ID'] || '').includes('.') ? 'client' : 'uuid'} cookies=${cookieHeader ? cookieHeader.split('; ').length : 0} captchaKey=${captcha?.key ? captcha.key.length : 0}`,
			'info'
		);
		try {
			if (captcha?.key) {
				engineLog(`[Claim] [${quest?.name || questId}] Gửi lại claim kèm X-Captcha-Key...`, 'info');
			}
			const res = (await this.rest.post(`/quests/${questId}/claim-reward`, {
				body: payload,
				headers,
				auth: false,
			})) as ClaimRewardApiResponse;
			return evaluateClaimResponse(res);
		} catch (err: any) {
			const raw = err?.rawError ?? err?.body ?? err;
			console.error(
				`[claimRewardOnce Error] [${quest?.name || questId}] HTTP ${err?.status || err?.statusCode}:`,
				JSON.stringify(err?.rawError || err?.body || err?.message || err)
			);
			engineLog(
				`[Claim] [${quest?.name || questId}] HTTP ${err?.status || err?.statusCode} body=${raw ? JSON.stringify(raw).slice(0, 400) : String(err?.message || err)}`,
				'error'
			);
			return classifyClaimError(err);
		}
	}

	private async solveChallenge(
		captcha: CaptchaChallengeInfo,
		quest?: Quest | null
	): Promise<{ ok: boolean; challenge?: PendingCaptchaChallenge; outcome: ClaimRewardOutcome }> {
		if (!hasNonecapKey()) {
			return {
				ok: false,
				outcome: {
					ok: false,
					status: 'captcha_required',
					error: 'Discord yêu cầu CAPTCHA nhưng chưa cấu hình NoneCap key',
				},
			};
		}

		try {
			const solveResult = await solveCaptchaWithPool(captcha, process.env.NONECAP_KEY);
			engineLog(
				`[NoneCap] Giải thành công cho ${quest?.name || 'quest'} (token length=${solveResult.token?.length ?? 0}, prefix=${solveResult.token?.slice(0, 3) ?? ''}, uaSame=${solveResult.userAgent === USER_AGENT}, respKey=${solveResult.respKey ? 'yes' : 'no'})`,
				'info'
			);
			return {
				ok: true,
				challenge: {
					key: solveResult.token,
					rqtoken: captcha.rqtoken,
					sessionId: captcha.sessionId,
					userAgent: solveResult.userAgent,
				},
				outcome: { ok: true, status: 'claimed' },
			};
		} catch (solveErr: any) {
			engineLog(`[NoneCap] Giải captcha thất bại: ${solveErr?.message ?? solveErr}`, 'error');
			return {
				ok: false,
				outcome: {
					ok: false,
					status: 'failed',
					error: `NoneCap giải captcha thất bại: ${solveErr?.message ?? solveErr}`,
				},
			};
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
				rqdata: body.captcha_rqdata,
				rqtoken: body.captcha_rqtoken,
				sessionId: body.captcha_session_id,
				userFlow: body.user_flow,
			},
			error: `Discord yêu cầu xác minh CAPTCHA (${body.captcha_service || 'hcaptcha'}) — sẽ tự giải nếu đã cấu hình NoneCap key.`,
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

	if (code === 10008) {
		return {
			ok: false,
			status: 'failed',
			httpStatus,
			error: `[${code}] ${msg}: Token Captcha bị Discord từ chối (lệch fingerprint / rqtoken / User-Agent)`,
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
			return isSupportedTaskType(q.detectTaskType());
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
		if (!isSupportedTaskType(taskType) && !quest.isCompleted()) return null;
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
