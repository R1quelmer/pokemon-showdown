/** Copa-only accounts. Passwords/tokens never enter Showdown chat or its assertion namespace. */
import { randomBytes, createHash, scrypt as derive, timingSafeEqual } from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';
import { S3Client, GetObjectCommand, PutObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { Dex } from '../sim/dex';
import { CLIENT } from './copa-replays';
import { copaTournaments, maxCopaPhotoSize, readCopaPhoto, writeCopaPhoto } from './copa-tournaments';
import { createCopaHistoryStorage, mutateCopaHistory, prepareCopaCampaign, type CopaHistoryStorage } from './copa-history';
import {
	COPA_AVATAR_FILE, COPA_AVATAR_ID, COPA_AVATAR_SIZE, copaAvatarFile, copaAvatarObject, prepareCopaAvatar,
	type CopaAvatarEntry,
} from './copa-avatar-catalog';
const scrypt = (password: string, salt: string) => new Promise<Buffer>((resolve, reject) => {
	derive(password, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }, (error, value) => {
		if (error)
			reject(error);
		else
			resolve(value);
	});
});
const DAY = 86400000;
const LEGACY_REGISTRATION_DATE = '2026-11-24T03:00:00.000Z';
const migrationNickname = 'Userr_360';
const registryKey = 'copa-accounts/v1/registry.json';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const secret = () => randomBytes(32).toString('base64url');
interface ProfilePokemon { species: string; shiny: boolean }
interface Partner extends ProfilePokemon { scale?: number, x?: number, y?: number }
export const PROFILE_REGIONS = ['Kanto', 'Johto', 'Hoenn', 'Sinnoh', 'Unova', 'Kalos', 'Alola', 'Galar', 'Hisui', 'Paldea'] as const;
type ProfileRegion = typeof PROFILE_REGIONS[number];
interface TrainerCompetition {
	region: ProfileRegion | '';
	dreamTeam: (ProfilePokemon | null)[];
}
interface TrainerCard extends TrainerCompetition {
	twitter?: string;
	discord?: string;
	bio: string;
	banner: string;
}
interface BattleStats { total: number; wins: number; losses: number }
interface Account {
	campaignHistoryId?: string;
	previousNicknameIds?: string[];
	nicknameHistory?: { from: string, to: string, at: string, backup: string }[];
	photoStorageId?: string;
	name: string;
	password: string | null;
	passwordReset?: string;
	disabled?: boolean;
	avatar?: string;
	partner?: Partner;
	nicknameColor?: string;
	photoVersion?: string;
	registeredAt?: string;
	registrationDateRetroactive?: true;
	trainerCard?: TrainerCard;
	badges?: ProfileRegion[];
	achievements?: string[];
	titles?: string[];
	battleStats?: BattleStats;
}
const LEGACY_NICKNAME_COLORS: Record<string, string> = {
	cyan: '#75e5fb', mint: '#8cf0bd', pink: '#ffaacf', lilac: '#d0baff', peach: '#ffc4a5',
};
// Contrast is measured against the client nickname swatch, #101d30.
function readableNicknameHex(hex: string) {
	const channel = (offset: number) => {
		const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
		return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
	};
	return (0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5) + 0.05) /
		0.062022890370193165 >= 4.5;
}
function publicNickname(account: Account) {
	return {
		nicknameColor: account.nicknameColor, badges: account.badges || [],
		goldNickname: PROFILE_REGIONS.every(region => account.badges?.includes(region)),
	};
}
interface PublicMember extends ReturnType<typeof publicNickname> {
	id: ID; name: string; avatar: string; partner?: Partner; photoVersion?: string;
}
interface Session {
	id: string;
	expires: number;
}
interface Grant extends Session {
	session: string;
}
interface Registry {
	version: 1;
	avatars?: Record<string, CopaAvatarEntry>;
	deletedNicknames?: Record<string, { backup: string, released: boolean }>;
	accounts: Record<string, Account>;
	sessions: Record<string, Session>;
	grants: Record<string, Grant>;
	recoveries: Record<string, Session>;
}
export interface AccountStore {
	history?: CopaHistoryStorage;
	putAvatar?(key: string, bytes: Buffer): Promise<void>;
	getAvatar?(key: string): Promise<Uint8Array | null>;
	read(): Promise<{
		value: Registry,
		etag?: string,
	}>;
	write(value: Registry, etag?: string): Promise<void>;
	backupNickname?(key: string, snapshot: unknown): Promise<void>;
	hasNicknameReferences?(ids: ReadonlySet<string>): Promise<boolean>;
}
export class AccountError extends Error {
	status: number;
	constructor(status: number, message: string) { super(message); this.status = status; }
}
export function emptyRegistry(): Registry {
	return { version: 1,
		accounts: { riquelme: { name: 'Riquelme', password: null } },
		sessions: {}, grants: {}, recoveries: {} };
}
let store: AccountStore | undefined;
function storage(): AccountStore {
	if (store)
		return store;
	const {
		R2_ENDPOINT: endpoint, R2_BUCKET: bucket,
		R2_ACCESS_KEY_ID: accessKeyId, R2_SECRET_ACCESS_KEY: secretAccessKey,
	} = process.env;
	if (!endpoint || !bucket || !accessKeyId || !secretAccessKey)
		throw new AccountError(503, 'Contas temporariamente indisponíveis.');
	const client = new S3Client({ region: 'auto', endpoint,
		credentials: { accessKeyId, secretAccessKey }, forcePathStyle: true });
	return (store = {
		history: createCopaHistoryStorage(client, bucket),
		async putAvatar(Key, Body) {
			await client.send(new PutObjectCommand({ Bucket: bucket, Key, Body, ContentType: 'image/png' }));
		},
		async getAvatar(Key) {
			try {
				const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key }));
				if (!result.Body || (result.ContentLength || 0) > COPA_AVATAR_SIZE) return null;
				const bytes = await result.Body.transformToByteArray();
				return bytes.length <= COPA_AVATAR_SIZE ? bytes : null;
			} catch (error: any) {
				if (error.$metadata?.httpStatusCode === 404) return null;
				throw error;
			}
		},
		async read() {
			try {
				const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: registryKey }));
				if (!result.Body || (result.ContentLength || 0) > 2 * 1024 * 1024)
					throw new Error('Invalid account registry');
				const body = await result.Body.transformToString();
				if (Buffer.byteLength(body) > 2 * 1024 * 1024)
					throw new Error('Invalid account registry');
				const value = JSON.parse(body);
				if (value.version !== 1 || !value.accounts || !value.sessions || !value.grants || !value.recoveries || !result.ETag)
					throw new Error('Invalid account registry');
				return { value, etag: result.ETag };
			} catch (error: any) {
				if (error.name === 'NoSuchKey' || error.$metadata?.httpStatusCode === 404)
					return { value: emptyRegistry() };
				throw new AccountError(503, 'Contas temporariamente indisponíveis.');
			}
		},
		async hasNicknameReferences(ids) {
			if (await copaTournaments.hasParticipantReferences(ids)) return true;
			for (const id of ids) {
				const result = await client.send(new ListObjectsV2Command({
					Bucket: bucket, Prefix: `replay-index/v1/player/${id}/`, MaxKeys: 1,
				}));
				if (result.Contents?.length || result.IsTruncated) return true;
			}
			return false;
		},
		async backupNickname(Key, snapshot) {
			const Body = JSON.stringify(snapshot);
			await client.send(new PutObjectCommand({
				Bucket: bucket, Key, Body, IfNoneMatch: '*', ContentType: 'application/json',
			}));
			const saved = await client.send(new GetObjectCommand({ Bucket: bucket, Key }));
			if (await saved.Body?.transformToString() !== Body) {
				throw new AccountError(503, 'Não foi possível verificar o backup.');
			}
		},
		async write(value, etag) {
			await client.send(new PutObjectCommand({ Bucket: bucket, Key: registryKey, Body: JSON.stringify(value),
				ContentType: 'application/json', ...(etag ? { IfMatch: etag } : { IfNoneMatch: '*' }) }));
		},
	});
}
function nameOf(value: unknown) {
	if (typeof value !== 'string' ||
		!/^[a-zA-Z0-9][a-zA-Z0-9 _]{0,17}$/.test(value.trim()) ||
		!/[a-zA-Z]/.test(value) ||
		/^guest/i.test(value))
		throw new AccountError(400, 'Nickname inválido.');
	const name = value.trim().replace(/ +/g, ' ');
	const id = name.toLowerCase().replace(/[^a-z0-9]/g, '');
	if (['__proto__', 'constructor', 'prototype'].includes(id))
		throw new AccountError(400, 'Nickname inválido.');
	return { name, id };
}
function priorNicknameOwner(value: Registry, id: string) {
	return Object.keys(value.accounts).find(current => value.accounts[current].previousNicknameIds?.includes(id));
}
function isProfileRegion(value: unknown): value is ProfileRegion {
	return PROFILE_REGIONS.some(region => region === value);
}
function trainerHandle(value: unknown, pattern: RegExp, label: string) {
	if (value === undefined) return undefined;
	const handle = typeof value === 'string' ? value.trim().replace(/^@/, '') : null;
	if (handle === null || (handle && !pattern.test(handle))) {
		throw new AccountError(400, `Informe um nome de usuário válido para ${label}.`);
	}
	return handle;
}
function validTrainerBanner(value: unknown): value is string {
	return typeof value === 'string' && value.length <= 6800 &&
		(!value || !!decodeCopaJpeg(value, 480, 180));
}
function decodeCopaJpeg(value: unknown, width: number, height: number) {
	if (typeof value !== 'string') return false;
	const match = /^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
	if (!match) return false;
	const bytes = Buffer.from(match[1], 'base64');
	if (bytes.length < 16 || bytes.toString('base64') !== match[1] ||
		bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return false;
	for (let i = 2; i + 9 < bytes.length;) {
		if (bytes[i] !== 0xff) return false;
		const marker = bytes[i + 1], length = bytes.readUInt16BE(i + 2);
		if (length < 2 || i + length + 2 > bytes.length) return false;
		if (marker === 0xc0 || marker === 0xc2) {
			return length >= 8 && bytes.readUInt16BE(i + 5) === height && bytes.readUInt16BE(i + 7) === width && bytes;
		}
		i += length + 2;
	}
	return false;
}
function isTrainerSpecies(species: ReturnType<typeof Dex.species.get>) {
	return species.exists && species.num > 0 && species.isNonstandard !== 'CAP' &&
		species.isNonstandard !== 'Custom' && !species.tags?.includes('Pokestar');
}
let trainerSpeciesCatalog: { id: string; name: string; sprite: string }[] | undefined;
function getTrainerSpeciesCatalog() {
	if (trainerSpeciesCatalog) return trainerSpeciesCatalog;
	const dex = Dex.mod('coparinha');
	const entries = new Map<string, { id: string; name: string; sprite: string }>();
	for (const base of dex.species.all()) {
		for (const name of [base.name, ...base.cosmeticFormes || []]) {
			const species = dex.species.get(name);
			if (isTrainerSpecies(species)) {
				entries.set(species.id, { id: species.id, name: species.name, sprite: species.spriteid });
			}
		}
	}
	return (trainerSpeciesCatalog = [...entries.values()].sort((a, b) => a.name.localeCompare(b.name)));
}
function profilePokemon(input: unknown): ProfilePokemon {
	const data = input as Partial<ProfilePokemon> | undefined;
	if (typeof data?.species !== 'string' || !/^[a-z0-9]{1,32}$/.test(data.species) || typeof data.shiny !== 'boolean') {
		throw new AccountError(400, 'Pokémon inválido.');
	}
	const species = Dex.mod('coparinha').species.get(data.species);
	if (!isTrainerSpecies(species) || species.id !== data.species) {
		throw new AccountError(400, 'Escolha uma espécie ou forma do National Dex.');
	}
	return { species: species.id, shiny: data.shiny };
}
function profilePartner(input: unknown): Partner {
	const partner = profilePokemon(input);
	const { scale, x, y } = input as Partial<Partner>;
	if (scale !== undefined && (!Number.isInteger(scale) || scale < 50 || scale > 150)) {
		throw new AccountError(400, 'Escolha uma escala entre 50% e 150%.');
	}
	if ((x !== undefined && (!Number.isInteger(x) || x < -2 || x > 16)) ||
		(y !== undefined && (!Number.isInteger(y) || y < -16 || y > 8))) {
		throw new AccountError(400, 'Posição do parceiro fora dos limites.');
	}
	return { ...partner, ...(scale === undefined ? {} : { scale }), ...(x ? { x } : {}), ...(y ? { y } : {}) };
}
function nicknameColor(choice: unknown) {
	if (typeof choice === 'string' && Object.hasOwn(LEGACY_NICKNAME_COLORS, choice)) {
		choice = LEGACY_NICKNAME_COLORS[choice];
	}
	if (choice !== null && (typeof choice !== 'string' || !/^#[0-9a-f]{6}$/i.test(choice))) {
		throw new AccountError(400, 'Informe uma cor HEX com seis dígitos.');
	}
	if (choice && !readableNicknameHex(choice)) {
		throw new AccountError(400, 'Escolha uma cor mais clara para manter o contraste do nickname.');
	}
	return choice?.toLowerCase();
}
function trainerLabels(input: unknown): string[] {
	if (!Array.isArray(input) || input.length > 12 || !input.every(label =>
		typeof label === 'string' && label.trim() && label.length <= 80 && !/[\x00-\x1f\x7f]/.test(label))) {
		throw new AccountError(400, 'Informe até 12 conquistas ou títulos de até 80 caracteres cada.');
	}
	return [...new Set(input.map(label => label.trim()))];
}

let deriving = 0;
async function passwordHash(password: unknown, salt = randomBytes(16).toString('hex')) {
	if (typeof password !== 'string' || password.length < 10 || password.length > 128)
		throw new AccountError(400, 'Use uma senha exclusiva da Copa Rinha com 10 a 128 caracteres.');
	if (deriving >= 2)
		throw new AccountError(429, 'Muitas tentativas. Aguarde.');
	deriving++;
	try {
		const value = await scrypt(password, salt);
		return `scrypt$32768$8$3$${salt}$${value.toString('hex')}`;
	} finally {
		deriving--;
	}
}
async function matches(password: unknown, stored: string | null) {
	const salt = stored?.split('$')[4] || '00000000000000000000000000000000';
	const candidate = await passwordHash(password, salt);
	const expected = stored || 'x'.repeat(candidate.length);
	return expected.length === candidate.length && timingSafeEqual(Buffer.from(candidate), Buffer.from(expected));
}
export class CopaAccounts {
	private source?: AccountStore;
	private now: () => number;
	private memberCache?: {
		expires: number,
		result: Promise<PublicMember[]>,
		aliases: Map<string, string>,
		photos: Map<string, string>,
	};
	constructor(source?: AccountStore, now = () => Date.now()) { this.source = source; this.now = now; }
	private async read() {
		const source = this.source || storage();
		for (let attempt = 0; attempt < 6; attempt++) {
			const snapshot = await source.read();
			const { value, etag } = snapshot;
			const legacy = Object.values(value.accounts).filter(account => account.password && !account.registeredAt);
			if (!legacy.length) return snapshot;
			for (const account of legacy) {
				account.registeredAt = LEGACY_REGISTRATION_DATE;
				account.registrationDateRetroactive = true;
			}
			if (Buffer.byteLength(JSON.stringify(value)) > 2 * 1024 * 1024)
				throw new AccountError(503, 'Registro de contas cheio.');
			try {
				await source.write(value, etag);
			} catch (error: any) {
				if (![409, 412].includes(error.$metadata?.httpStatusCode))
					throw new AccountError(503, 'Contas temporariamente indisponíveis.');
			}
			// Reload the ETag before handing the migrated registry to a caller that may write it.
		}
		throw new AccountError(409, 'Outra alteração está em andamento. Tente novamente.');
	}
	private async change<T>(operation: (value: Registry) => T, changesMembers = false, pruneExpired = true): Promise<T> {
		for (let attempt = 0; attempt < 6; attempt++) {
			const { value, etag } = await this.read();
			const now = this.now();
			for (const table of pruneExpired ? [value.sessions, value.grants, value.recoveries] : []) {
				for (const [id, session] of Object.entries(table))
					if (session.expires <= now)
						delete table[id];
			}
			const result = operation(value);
			if (Buffer.byteLength(JSON.stringify(value)) > 2 * 1024 * 1024)
				throw new AccountError(503, 'Registro de contas cheio.');
			try {
				await (this.source || storage()).write(value, etag);
				if (changesMembers) this.memberCache = undefined;
				return result;
			} catch (error: any) {
				if (![409, 412].includes(error.$metadata?.httpStatusCode))
					throw new AccountError(503, 'Contas temporariamente indisponíveis.');
			}
		}
		throw new AccountError(409, 'Outra alteração está em andamento. Tente novamente.');
	}
	publicMembers() {
		if (this.memberCache && this.memberCache.expires > this.now()) return this.memberCache.result;
		const aliases = new Map<string, string>();
		const photos = new Map<string, string>();
		const result = this.read().then(({ value }) => {
			for (const [id, account] of Object.entries(value.accounts)) {
				for (const previous of account.previousNicknameIds || []) aliases.set(previous, id);
				if (account.photoStorageId) photos.set(id, account.photoStorageId);
			}
			return Object.entries(value.accounts)
				.filter(([, account]) => account.password && !account.disabled)
				.map(([id, account]) => ({
					id: id as ID, name: account.name, avatar: account.avatar || 'unknown', partner: account.partner,
					photoVersion: account.photoVersion, ...publicNickname(account),
				}));
		});
		this.memberCache = { expires: this.now() + 30000, result, aliases, photos };
		return result;
	}
	private avatarCache?: { expires: number, entries: Promise<Record<string, CopaAvatarEntry>> };
	private avatarImages = new Map<string, Promise<Uint8Array | null>>();

	private catalog() {
		if (this.avatarCache && this.avatarCache.expires > this.now()) return this.avatarCache.entries;
		const entries = (this.source || storage()).read().then(({ value }) => value.avatars || {});
		this.avatarCache = { expires: this.now() + 15000, entries };
		return entries.catch(error => {
			if (this.avatarCache?.entries === entries) this.avatarCache = undefined;
			throw error;
		});
	}

	async catalogAvatarNames() {
		return Object.entries(await this.catalog()).filter(([, entry]) => !entry.retired).map(([id]) => copaAvatarFile(id));
	}

	async catalogAvatar(choice: string) {
		const id = COPA_AVATAR_FILE.exec(choice)?.[1] || choice;
		if (!COPA_AVATAR_ID.test(id)) return null;
		const entries = await this.catalog();
		return Object.hasOwn(entries, id) && !entries[id].retired ? copaAvatarFile(id) : null;
	}

	async publicAvatar(id: string, revision?: string) {
		const entries = await this.catalog();
		const entry = Object.hasOwn(entries, id) ? entries[id] : undefined;
		if (!entry || (revision && entry.revision !== revision)) return null;
		return entry;
	}

	readCatalogAvatar(id: string, revision: string) {
		const key = copaAvatarObject(id, revision);
		const cached = this.avatarImages.get(key);
		if (cached) return cached;
		if (this.avatarImages.size >= 64) this.avatarImages.delete(this.avatarImages.keys().next().value!);
		const load = (this.source || storage()).getAvatar?.(key) || Promise.resolve(null);
		const pending = load.then(bytes => {
			if (!bytes && this.avatarImages.get(key) === pending) this.avatarImages.delete(key);
			return bytes;
		}, error => {
			if (this.avatarImages.get(key) === pending) this.avatarImages.delete(key);
			throw error;
		});
		this.avatarImages.set(key, pending);
		return pending;
	}

	async manageAvatars(action: string, data: {
		id?: unknown, name?: unknown, image?: unknown, revision?: unknown, currentName?: unknown,
	}) {
		const source = this.source || storage();
		if (action === 'list-avatars') {
			const { value } = await source.read();
			const avatars = Object.entries(value.avatars || {}).filter(([, entry]) => !entry.retired).map(([id, entry]) => ({
				id, name: entry.name, revision: entry.revision,
				inUse: Object.values(value.accounts).filter(account => account.avatar === copaAvatarFile(id)).length,
			}));
			return { avatars };
		}
		const { id, revision, currentName } = data;
		if (typeof id !== 'string' || !COPA_AVATAR_ID.test(id) || id === 'oguri-cap' ||
			['constructor', 'prototype'].includes(id)) {
			throw new AccountError(400, 'Use até 32 letras minúsculas, números ou hífens em um identificador disponível.');
		}
		const inspect = (value: Registry) => {
			const entries = value.avatars ||= {};
			const current = Object.hasOwn(entries, id) ? entries[id] : undefined;
			if (action === 'create-avatar') {
				if (current) throw new AccountError(409, 'Este identificador já está reservado.');
			} else {
				if (!current || current.retired) throw new AccountError(404, 'Avatar não encontrado.');
				if (current.revision !== revision || current.name !== currentName) {
					throw new AccountError(409, 'O avatar mudou. Atualize o catálogo.');
				}
			}
			return { entries, current };
		};
		if (action === 'delete-avatar') {
			await this.change(value => {
				const { current } = inspect(value);
				if (Object.values(value.accounts).some(account => account.avatar === copaAvatarFile(id))) {
					throw new AccountError(409, 'Este avatar está em uso e não pode ser excluído.');
				}
				// Keep saved battle and replay identifiers resolvable.
				current!.retired = true;
			}, false, false);
			this.avatarCache = undefined;
			return { success: true };
		}
		if (typeof data.name !== 'string' || !data.name.trim() || data.name.trim().length > 60 ||
			[...data.name].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) throw new AccountError(400, 'Informe um nome com até 60 caracteres.');
		const name = data.name.trim();
		inspect((await source.read()).value);
		let image: ReturnType<typeof prepareCopaAvatar> | undefined;
		if (data.image !== undefined || action === 'create-avatar') {
			try {
				image = prepareCopaAvatar(data.image);
			} catch (error) {
				throw new AccountError(400, (error as Error).message);
			}
			if (!source.putAvatar) throw new AccountError(503, 'Armazenamento de avatares indisponível.');
			await source.putAvatar(copaAvatarObject(id, image.revision), image.png);
		}
		await this.change(value => {
			const { entries, current } = inspect(value);
			entries[id] = image ? { name, revision: image.revision, crop: image.crop } : { ...current!, name };
		}, false, false);
		this.avatarCache = undefined;
		return { success: true };
	}

	async setAvatar(proof: Grant, avatar: string) {
		await this.change(value => {
			const session = value.sessions[proof.session];
			const account = value.accounts[proof.id];
			if (session?.id !== proof.id || session.expires <= this.now() || proof.expires <= this.now() ||
				!account?.password || account.disabled) {
				throw new AccountError(401, 'Sessão inválida ou expirada.');
			}
			const custom = COPA_AVATAR_FILE.exec(avatar)?.[1];
			if (custom && (!Object.hasOwn(value.avatars || {}, custom) || value.avatars![custom].retired)) {
				throw new AccountError(400, 'Avatar indisponível.');
			}
			account.avatar = avatar;
		}, true);
	}
	async setPartner(token: unknown, input: unknown) {
		const partner = input === null ? undefined : profilePokemon(input);
		return this.change(value => {
			const session = this.session(value, token);
			const account = value.accounts[session.id];
			account.partner = partner;
			return { partner: account.partner || null };
		}, true);
	}
	async setNicknameColor(token: unknown, choice: unknown) {
		const color = nicknameColor(choice);
		return this.change(value => {
			const session = this.session(value, token);
			const account = value.accounts[session.id];
			account.nicknameColor = color;
			return { nicknameColor: color || null };
		}, true, false);
	}
	async trainer(name: unknown) {
		const { id } = nameOf(name);
		const { value } = await this.read();
		const current = priorNicknameOwner(value, id) || id;
		const account = value.accounts[current];
		if (!account?.password || account.disabled) return null;
		return {
			name: account.name, avatar: account.avatar || 'unknown', partner: account.partner,
			registeredAt: account.registeredAt, card: account.trainerCard, photoVersion: account.photoVersion,
			...publicNickname(account),
			achievements: account.achievements || [], titles: account.titles || [],
			stats: account.battleStats,
			online: global.Users?.getExact(current)?.connections.some(connection =>
				connection.user && connection.hasCopaSession(connection.user)) || false,
		};
	}
	async campaignHistory(name: unknown) {
		const id = nameOf(name).id;
		const source = this.source || storage();
		const { value } = await source.read();
		const account = value.accounts[priorNicknameOwner(value, id) || id];
		if (!account?.password || account.disabled) throw new AccountError(404, 'Perfil indisponível.');
		if (!account.campaignHistoryId) return [];
		if (!source.history) throw new AccountError(503, 'Histórico temporariamente indisponível.');
		return (await source.history.read(account.campaignHistoryId)).value.campaigns;
	}
	async editCampaignHistory(token: unknown, name: unknown, action: unknown, input: unknown) {
		const id = nameOf(name).id;
		const source = this.source || storage();
		const { value } = await source.read();
		const authorize = (registry: Registry) => {
			const session = this.session(registry, token);
			if (session.id !== id) throw new AccountError(403, 'Só o proprietário pode editar este histórico.');
			return registry.accounts[id];
		};
		const account = authorize(value);
		const mutation = prepareCopaCampaign(action, input, profilePokemon);
		if (!source.history) throw new AccountError(503, 'Histórico temporariamente indisponível.');
		if (!account.campaignHistoryId && mutation.revision) throw new AccountError(409, 'Campanha não encontrada.');
		// The private pointer survives renames and is never shared with a reused nickname.
		const historyId = account.campaignHistoryId || await this.change(
			registry => authorize(registry).campaignHistoryId ||= secret(), false, false
		);
		return mutateCopaHistory(source.history, historyId, mutation);
	}

	async setPhoto(token: unknown, input: unknown) {
		const { value } = await this.read();
		const session = this.session(value, token);
		const bytes = input === null ? null : decodeCopaJpeg(input, 600, 240);
		if (bytes === false || (bytes && bytes.length > maxCopaPhotoSize)) {
			throw new AccountError(400, 'Envie um JPEG de 600 × 240 pixels com até 128 KiB.');
		}
		const photoVersion = bytes ? secret() : null;
		const storageId = value.accounts[session.id].photoStorageId || session.id;
		if (photoVersion && bytes) await writeCopaPhoto(storageId, photoVersion, bytes);
		const previous = await this.change(current => {
			const owner = this.session(current, token);
			const account = current.accounts[owner.id];
			const old = account.photoVersion;
			if (photoVersion) account.photoVersion = photoVersion;
			else delete account.photoVersion;
			return old;
		}, true, false);
		if (previous) await writeCopaPhoto(storageId, previous, null).catch(() => {});
		return { photoVersion };
	}

	async setTrainer(token: unknown, input: unknown, photo?: unknown, cosmetics?: {
		avatar?: unknown, partner?: unknown, nicknameColor?: unknown,
	}) {
		const data = input as Pick<TrainerCard, 'bio' | 'banner' | 'twitter' | 'discord'> | undefined;
		if (typeof data?.bio !== 'string' || data.bio.length > 360 || !validTrainerBanner(data.banner)) {
			throw new AccountError(400, 'Perfil inválido. Use uma imagem leve e até 360 caracteres na biografia.');
		}
		const twitter = trainerHandle(data.twitter, /^[a-zA-Z0-9_]{1,15}$/, 'Twitter/X');
		const discord = trainerHandle(data.discord, /^(?!.*\.\.)[a-z0-9_.]{2,32}$/, 'Discord');
		const bytes = photo === undefined || photo === null ? null : decodeCopaJpeg(photo, 600, 240);
		if (bytes === false || (bytes && bytes.length > maxCopaPhotoSize)) {
			throw new AccountError(400, 'Envie um JPEG de 600 × 240 pixels com até 128 KiB.');
		}
		const avatar = cosmetics?.avatar;
		if (avatar !== undefined && (typeof avatar !== 'string' || !/^#?[a-z0-9][a-z0-9.-]{0,79}$/.test(avatar))) {
			throw new AccountError(400, 'Escolha um avatar disponível para a sua conta.');
		}
		const partner = cosmetics?.partner == null ? undefined : profilePartner(cosmetics.partner);
		const color = cosmetics?.nicknameColor === undefined ? undefined : nicknameColor(cosmetics.nicknameColor);
		const selectedAvatar = (value: Registry, account: Account, id: string) => {
			if (avatar === undefined) return;
			const custom = COPA_AVATAR_FILE.exec(avatar)?.[1];
			if (custom && Object.hasOwn(value.avatars || {}, custom) && !value.avatars![custom].retired) return avatar;
			for (const candidate of [id, ...account.previousNicknameIds || []]) {
				const allowed = global.Users?.Avatars?.canUse(candidate as ID, avatar);
				if (allowed) return allowed;
			}
			throw new AccountError(400, 'Escolha um avatar disponível para a sua conta.');
		};
		let storageId: string | undefined;
		const version = bytes ? secret() : null;
		if (bytes && version) {
			const { value } = await this.read();
			const session = this.session(value, token);
			const account = value.accounts[session.id];
			selectedAvatar(value, account, session.id);
			storageId = account.photoStorageId || session.id;
			// Stage an immutable object before publishing its reference with the card.
			await writeCopaPhoto(storageId, version, bytes);
		}
		const changesMembers = photo !== undefined || avatar !== undefined ||
			cosmetics?.partner !== undefined || cosmetics?.nicknameColor !== undefined;
		const saved = await this.change(value => {
			const session = this.session(value, token);
			const account = value.accounts[session.id];
			const currentStorageId = account.photoStorageId || session.id;
			if (storageId && storageId !== currentStorageId) {
				throw new AccountError(409, 'A conta foi alterada. Tente novamente.');
			}
			const nextAvatar = selectedAvatar(value, account, session.id);
			if (nextAvatar) account.avatar = nextAvatar;
			if (cosmetics?.partner !== undefined) account.partner = partner;
			if (cosmetics?.nicknameColor !== undefined) account.nicknameColor = color;
			const card: TrainerCard = {
				region: account.trainerCard?.region || '', dreamTeam: account.trainerCard?.dreamTeam || Array(6).fill(null),
				bio: data.bio.trim(), banner: data.banner,
				...((twitter ?? account.trainerCard?.twitter) ? { twitter: twitter ?? account.trainerCard?.twitter } : {}),
				...((discord ?? account.trainerCard?.discord) ? { discord: discord ?? account.trainerCard?.discord } : {}),
			};
			const previous = account.photoVersion;
			account.trainerCard = card;
			if (version) account.photoVersion = version;
			else if (photo === null) delete account.photoVersion;
			return {
				card, previous, storageId: currentStorageId, photoVersion: account.photoVersion || null,
				id: session.id, avatar: nextAvatar,
			};
		}, changesMembers, false);
		if (saved.avatar) {
			const user = global.Users?.getExact(saved.id);
			if (user?.connections.some(connection => connection.hasCopaSession(user))) {
				user.avatar = saved.avatar;
				user.update();
			}
		}
		if (photo !== undefined && saved.previous) {
			await writeCopaPhoto(saved.storageId, saved.previous, null).catch(() => {});
		}
		return { card: saved.card, photoVersion: saved.photoVersion };
	}

	private async adminTrainer(action: string, name: unknown, input: unknown) {
		const { id } = nameOf(name);
		if (action === 'get-trainer') {
			const { value } = await this.read();
			const account = value.accounts[id];
			if (!account?.password) throw new AccountError(404, 'Conta registrada não encontrada.');
			return { profile: {
				name: account.name, region: account.trainerCard?.region || '',
				dreamTeam: account.trainerCard?.dreamTeam || Array(6).fill(null),
				badges: account.badges || [], achievements: account.achievements || [], titles: account.titles || [],
			} };
		}
		const data = input as (Partial<TrainerCompetition> & {
			badges?: unknown; achievements?: unknown; titles?: unknown;
		}) | undefined;
		if (!data || (data.region !== '' && !isProfileRegion(data.region)) ||
			!Array.isArray(data.dreamTeam) || data.dreamTeam.length !== 6 ||
			!Array.isArray(data.badges) || data.badges.length > PROFILE_REGIONS.length || !data.badges.every(isProfileRegion)) {
			throw new AccountError(400, 'Confira a região de origem, o Hall da Fama e as regiões concluídas.');
		}
		const region = data.region;
		const dreamTeam = data.dreamTeam.map(slot => {
			if (slot === null) return null;
			const species = typeof slot?.species === 'string' && slot.species.length <= 48 ? toID(slot.species) : '';
			return profilePokemon({ species, shiny: slot?.shiny });
		});
		const selected = new Set(data.badges);
		const achievements = trainerLabels(data.achievements);
		const titles = trainerLabels(data.titles);
		return this.change(value => {
			const account = value.accounts[id];
			if (!account?.password) throw new AccountError(404, 'Conta registrada não encontrada.');
			account.trainerCard = { bio: '', banner: '', ...account.trainerCard, region, dreamTeam };
			account.badges = PROFILE_REGIONS.filter(item => selected.has(item));
			account.achievements = achievements;
			account.titles = titles;
			return { success: true };
		}, true, false);
	}

	async recordTrainerBattle(players: readonly { id: ID; account: ID | undefined }[], winner: ID) {
		if (!players.some(player => player.account)) return;
		await this.change(value => {
			for (const player of players) {
				const account = player.account && value.accounts[priorNicknameOwner(value, player.account) || player.account];
				if (!account || !account.password || account.disabled) continue;
				const stats = account.battleStats ||= { total: 0, wins: 0, losses: 0 };
				stats.total++;
				if (winner === player.id) stats.wins++;
				else if (winner) stats.losses++;
			}
		});
	}

	private session(value: Registry, token: unknown) {
		if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token))
			throw new AccountError(401, 'Sessão inválida ou expirada.');
		const session = value.sessions[hash(token)];
		if (!session ||
			session.expires <= this.now() ||
			!value.accounts[session.id]?.password ||
			(value.accounts[session.id].disabled || value.accounts[session.id].passwordReset))
			throw new AccountError(401, 'Sessão inválida ou expirada.');
		return session;
	}
	private issue(value: Registry, id: string) {
		if (Object.keys(value.sessions).length >= 4096)
			throw new AccountError(429, 'Limite de sessões atingido.');
		const token = secret(), expires = this.now() + 30 * DAY;
		value.sessions[hash(token)] = { id, expires };
		return { name: value.accounts[id].name, token, expires };
	}
	async authenticate(action: string, name: unknown, password: unknown) {
		const user = nameOf(name);
		if (global.Users?.isTrusted(user.id as ID))
			throw new AccountError(403, 'Nome protegido pelo servidor oficial.');
		if (action === 'register') {
			if (global.Users?.getExact(user.id)?.connected) throw new AccountError(409, 'Nickname em uso.');
			const encoded = await passwordHash(password);
			return this.change(value => {
				if (Object.hasOwn(value.accounts, user.id) || value.deletedNicknames?.[user.id] || priorNicknameOwner(value, user.id))
					throw new AccountError(409, 'Nickname registrado ou reservado.');
				if (Object.keys(value.accounts).length >= 1000)
					throw new AccountError(503, 'Limite de contas atingido.');
				value.accounts[user.id] = { name: user.name, password: encoded, registeredAt: new Date(this.now()).toISOString() };
				return this.issue(value, user.id);
			}, true);
		}
		const { value } = await this.read();
		const account = Object.hasOwn(value.accounts, user.id) ? value.accounts[user.id] : undefined;
		if (!await matches(password, account?.password || null) || !account || account.disabled)
			throw new AccountError(401, 'Nickname ou senha incorretos.');
		const expected = account.password;
		if (account.passwordReset) throw new AccountError(401, 'Defina uma nova senha em Recuperação administrativa de conta.');
		return this.change(current => {
			const latest = current.accounts[user.id];
			if (latest?.password !== expected || latest.disabled || latest.passwordReset)
				throw new AccountError(401, 'Nickname ou senha incorretos.');
			return this.issue(current, user.id);
		});
	}
	async grant(token: unknown, challenge: unknown) {
		if (typeof challenge !== 'string' || !/^\d+\|[a-f0-9]{256}$/i.test(challenge))
			throw new AccountError(400, 'Conexão inválida.');
		return this.change(value => {
			const session = this.session(value, token);
			value.grants[hash(challenge.split('|')[1])] = {
				...session, expires: this.now() + 30000,
				session: hash(token as string) };
			return { name: value.accounts[session.id].name, expires: session.expires };
		});
	}
	async consume(challenge: string, id: string) {
		return this.change(value => {
			const grant = value.grants[hash(challenge)];
			if (!grant ||
				grant.id !== id ||
				grant.expires <= this.now() ||
				!value.sessions[grant.session] ||
				value.sessions[grant.session].expires <= this.now() ||
				value.accounts[id]?.disabled || value.accounts[id]?.passwordReset)
				throw new AccountError(401, 'Identificação local inválida.');
			delete value.grants[hash(challenge)];
			return {
				id, session: grant.session, expires: value.sessions[grant.session].expires, avatar: value.accounts[id]?.avatar,
				previousNicknameIds: value.accounts[id]?.previousNicknameIds || [],
				catalogAvatar: (() => {
					const custom = COPA_AVATAR_FILE.exec(value.accounts[id]?.avatar || '')?.[1];
					return !!(custom && Object.hasOwn(value.avatars || {}, custom) && !value.avatars![custom].retired);
				})(),
			};
		});
	}
	async protectedName(id: string) {
		const { value } = await this.read();
		return Object.hasOwn(value.accounts, id) || !!value.deletedNicknames?.[id] || !!priorNicknameOwner(value, id);
	}
	async nicknameAliases() {
		const members = this.publicMembers();
		const aliases = this.memberCache!.aliases;
		await members;
		return aliases;
	}
	async photoStorageId(id: string, version: string) {
		const members = this.publicMembers();
		const { aliases, photos } = this.memberCache!;
		const entries = await members;
		const current = aliases.get(id) || id;
		return entries.some(member => member.id === current && member.photoVersion === version) ?
			photos.get(current) || current : null;
	}
	async logout(token: unknown) {
		const result = await this.change(value => {
			this.session(value, token);
			const session = hash(token as string);
			delete value.sessions[session];
			for (const [id, grant] of Object.entries(value.grants))
				if (grant.session === session)
					delete value.grants[id];
			return { success: true };
		});
		revokeLive(undefined, hash(token as string));
		return result;
	}
	async validSessions() { return (await this.read()).value; }
	async changeNickname(input: { source?: unknown, nickname?: unknown, confirmation?: unknown }) {
		const source = nameOf(input.source).id;
		const target = nameOf(input.nickname);
		const store = this.source || storage();
		const { value, etag } = await store.read();
		const account = value.accounts[source];
		if (!account?.password) throw new AccountError(404, 'Conta cadastrada não encontrada.');
		if (account.name === target.name) throw new AccountError(409, 'O nickname já é o atual.');
		if (target.id !== source) {
			const owner = priorNicknameOwner(value, target.id);
			const deleted = value.deletedNicknames?.[target.id];
			if (deleted && (!deleted.released || !store.hasNicknameReferences ||
				await store.hasNicknameReferences(new Set([target.id])))) {
				throw new AccountError(409, 'O identificador de destino está protegido por referências históricas.');
			}
			if (Object.hasOwn(value.accounts, target.id) || owner && owner !== source ||
				global.Users?.getExact(target.id)?.connected || global.Users?.isTrusted(target.id as ID)) {
				throw new AccountError(409, 'O identificador de destino pertence a outra conta, está reservado ou em uso.');
			}
		}
		const confirmation = hash(JSON.stringify([source, target, account]));
		const preview = {
			current: account.name, currentId: source, nickname: target.name, newId: target.id,
			confirmation, history: account.nicknameHistory || [],
		};
		if (input.confirmation === undefined) return preview;
		if (confirmation !== input.confirmation) {
			throw new AccountError(409, 'O registro mudou. Faça uma nova conferência.');
		}
		if (!etag || !store.backupNickname) throw new AccountError(503, 'Backup indisponível.');
		const at = new Date(this.now()).toISOString();
		const backup = `copa-accounts/private/nickname-backups/${source}/${secret()}.json`;
		const snapshot = {
			source, target: target.id, at, account,
			photo: account.photoVersion ?
				await readCopaPhoto(account.photoStorageId || source, account.photoVersion) : null,
		};
		if (account.photoVersion && !snapshot.photo) throw new AccountError(503, 'A foto da conta não pôde ser verificada.');
		await store.backupNickname(backup, {
			...snapshot, photo: snapshot.photo ? Buffer.from(snapshot.photo).toString('base64') : null,
		});
		const previousIds = new Set(account.previousNicknameIds || []);
		if (source !== target.id) previousIds.add(source);
		previousIds.delete(target.id);
		delete value.accounts[source];
		if (value.deletedNicknames) delete value.deletedNicknames[target.id];
		value.accounts[target.id] = {
			...account, name: target.name, previousNicknameIds: [...previousIds],
			photoStorageId: account.photoStorageId || source,
			nicknameHistory: [...account.nicknameHistory || [], { from: account.name, to: target.name, at, backup }],
		};
		for (const table of [value.sessions, value.recoveries, value.grants]) {
			for (const [key, entry] of Object.entries(table)) {
				// A pending password reset follows the account; other credentials are revoked.
				if (table === value.recoveries && key === account.passwordReset && entry.id === source) {
					entry.id = target.id;
				} else if (entry.id === source || entry.id === target.id) {
					delete table[key];
				}
			}
		}
		if (Buffer.byteLength(JSON.stringify(value)) > 2 * 1024 * 1024) {
			throw new AccountError(503, 'Registro de contas cheio.');
		}
		try {
			await store.write(value, etag);
		} catch (error: any) {
			// A timeout can happen after R2 saved the new identity. Verify before reporting failure.
			const persisted = await store.read().catch(() => null);
			if (persisted?.value.accounts[target.id]?.nicknameHistory?.at(-1)?.backup !== backup) {
				if ([409, 412].includes(error.$metadata?.httpStatusCode)) {
					throw new AccountError(409, 'O registro mudou. Faça uma nova conferência.');
				}
				throw new AccountError(503, 'Não foi possível confirmar a alteração. Consulte a conta antes de tentar novamente.');
			}
		}
		this.memberCache = undefined;
		revokeLive(source);
		if (target.id !== source) revokeLive(target.id);
		return { nickname: target.name, id: target.id, at };
	}

	async deleteAccount(input: { source?: unknown, confirmation?: unknown, nickname?: unknown }) {
		const { id } = nameOf(input.source);
		const store = this.source || storage();
		const { value, etag } = await store.read();
		const account = value.accounts[id];
		if (!account?.password) throw new AccountError(404, 'Conta cadastrada não encontrada.');
		const ids = new Set([id, ...account.previousNicknameIds || []]);
		const confirmation = hash(JSON.stringify(['delete-account', id, account]));
		const hasHistory = !!account.battleStats?.total ||
			!store.hasNicknameReferences || await store.hasNicknameReferences(ids);
		const inUse = [...ids].some(current => global.Users?.isTrusted(current as ID) ||
			global.Users?.getExact(current)?.games.size);
		const reason = hasHistory ? 'A conta está vinculada a torneios ou ao histórico de batalhas.' :
			inUse ? 'A conta está protegida ou ainda tem partidas em andamento.' : null;
		if (input.confirmation === undefined) {
			return {
				id, current: account.name, registeredAt: account.registeredAt ?? null, disabled: !!account.disabled,
				avatar: account.avatar ?? null, partner: account.partner ?? null, badges: account.badges || [],
				hasPhoto: !!account.photoVersion, reason, confirmation: reason ? null : confirmation,
				sessions: Object.values(value.sessions).filter(session =>
					session.id === id && session.expires > this.now()).length,
			};
		}
		if (confirmation !== input.confirmation || input.nickname !== account.name) {
			throw new AccountError(409, 'Seleção ou nickname de confirmação inválido. Confira a conta novamente.');
		}
		if (reason) throw new AccountError(409, reason);
		if (!etag || !store.backupNickname) throw new AccountError(503, 'Backup indisponível.');
		const at = new Date(this.now()).toISOString();
		const backup = `copa-accounts/private/deletion-backups/${id}/${secret()}.json`;
		const photo = account.photoVersion ? await readCopaPhoto(account.photoStorageId || id, account.photoVersion) : null;
		if (account.photoVersion && !photo) throw new AccountError(503, 'A foto da conta não pôde ser verificada.');
		await store.backupNickname(backup, {
			id, at, account, photo: photo ? Buffer.from(photo).toString('base64') : null,
		});
		if (await store.hasNicknameReferences!(ids)) {
			throw new AccountError(409, 'Foram encontradas novas referências. A conta foi preservada.');
		}

		delete value.accounts[id];
		const deleted = value.deletedNicknames ||= {};
		for (const current of ids) deleted[current] = { backup, released: current === id };
		for (const table of [value.sessions, value.recoveries, value.grants]) {
			for (const [key, entry] of Object.entries(table)) {
				if (ids.has(entry.id)) delete table[key];
			}
		}
		if (Buffer.byteLength(JSON.stringify(value)) > 2 * 1024 * 1024) {
			throw new AccountError(503, 'Registro de contas cheio.');
		}
		try {
			await store.write(value, etag);
		} catch (error: any) {
			const persisted = await store.read().catch(() => null);
			if (persisted?.value.deletedNicknames?.[id]?.backup !== backup) {
				if ([409, 412].includes(error.$metadata?.httpStatusCode)) {
					throw new AccountError(409, 'O registro mudou. Faça uma nova conferência.');
				}
				throw new AccountError(503, 'Não foi possível confirmar a exclusão. Consulte a conta antes de tentar novamente.');
			}
		}
		this.memberCache = undefined;
		for (const current of ids) revokeLive(current);
		return { id, deleted: true };
	}

	async resetPassword(source: unknown, confirmation?: string) {
		const { id } = nameOf(source);
		const inspect = (value: Registry) => {
			const account = value.accounts[id];
			if (!account?.password) throw new AccountError(404, 'Conta registrada não encontrada.');
			return {
				account,
				confirmation: hash(JSON.stringify([
					id, account.name, account.password, account.passwordReset, !!account.disabled,
				])),
			};
		};
		if (confirmation === undefined) {
			const { value } = await (this.source || storage()).read();
			const review = inspect(value);
			return { id, name: review.account.name, confirmation: review.confirmation };
		}
		const recovery = secret();
		const result = await this.change(value => {
			const review = inspect(value);
			if (review.confirmation !== confirmation) throw new AccountError(409, 'O registro mudou. Confira a conta novamente.');
			const expires = this.now() + DAY;
			const key = this.issueRecovery(value, id, recovery, expires);
			review.account.passwordReset = key;
			for (const [key, grant] of Object.entries(value.grants)) {
				if (grant.id === id) delete value.grants[key];
			}
			return { name: review.account.name, recovery, expires };
		}, false, false);
		revokeLive(id);
		return result;
	}

	private issueRecovery(value: Registry, id: string, recovery: string, expires: number) {
		for (const table of [value.recoveries, value.sessions]) {
			for (const [key, entry] of Object.entries(table)) {
				if (entry.id === id) delete table[key];
			}
		}
		const key = hash(recovery);
		value.recoveries[key] = { id, expires };
		return key;
	}

	async admin(action: string, names: unknown, regions?: unknown) {
		if (action === 'preview-userr360-migration') {
			// The ordinary read path backfills legacy dates. A preview must never write to R2.
			const { value } = await (this.source || storage()).read();
			const describe = (id: string, expectedName: string) => {
				const account = value.accounts[id];
				return {
					id, expectedName, name: account?.name ?? null,
					matches: account?.name === expectedName && !!account.password,
					registeredAt: account?.registeredAt ?? null,
					registrationDateRetroactive: !!account?.registrationDateRetroactive,
					disabled: !!account?.disabled,
					sessions: Object.values(value.sessions).filter(session =>
						session.id === id && session.expires > this.now()).length,
					badges: account?.badges?.length ?? 0,
					battles: account?.battleStats?.total ?? 0,
					hasTournamentPhoto: !!account?.photoVersion,
				};
			};
			return {
				migrationPreview: {
					original: describe('donguilherme', 'Don Guilherme'),
					duplicate: describe('userr360', 'Userr360'),
					destination: migrationNickname,
				},
			};
		}
		if (action === 'trainer-species') return { species: getTrainerSpeciesCatalog() };
		if (action === 'get-trainer' || action === 'save-trainer') return this.adminTrainer(action, names, regions);
		if (action === 'list') {
			const { value } = await this.read();
			return { accounts: Object.entries(value.accounts).map(([id, account]) => ({
				id, name: account.name,
				registered: !!account.password, disabled: !!account.disabled, badges: account.badges || [],
				sessions: Object.values(value.sessions)
					.filter(session => session.id === id && session.expires > this.now()).length })) };
		}
		if (!Array.isArray(names) || !names.length || names.length > 100)
			throw new AccountError(400, 'Informe de 1 a 100 nicknames.');
		const users = names.map(nameOf);
		const badgeAction = action === 'award-badge' || action === 'remove-badge';
		const selected = Array.isArray(regions) ? regions : [regions];
		if (badgeAction && (!selected.length || selected.length > PROFILE_REGIONS.length ||
			!selected.every(isProfileRegion))) {
			throw new AccountError(400, 'Selecione uma ou mais regiões válidas.');
		}
		const recovery = secret();
		const result = await this.change(value => {
			for (const user of users) {
				const account = Object.hasOwn(value.accounts, user.id) ? value.accounts[user.id] : undefined;
				if (action === 'reserve') {
					if (!account && !value.deletedNicknames?.[user.id] && !priorNicknameOwner(value, user.id))
						value.accounts[user.id] = { name: user.name, password: null };
				} else if (action === 'release') {
					if (account?.password)
						throw new AccountError(409, 'Contas registradas são permanentes. Use desativar.');
					delete value.accounts[user.id];
				} else if (badgeAction) {
					if (!account?.password) throw new AccountError(404, 'Conta registrada não encontrada.');
					const badges = new Set(account.badges);
					for (const region of selected) {
						if (action === 'award-badge') badges.add(region);
						else badges.delete(region);
					}
					account.badges = PROFILE_REGIONS.filter(item => badges.has(item));
				} else if (action === 'disable' || action === 'enable') {
					if (!account)
						throw new AccountError(404, 'Conta não encontrada.');
					account.disabled = action === 'disable';
				} else if (action === 'recover' && users.length === 1 && account) {
					this.issueRecovery(value, user.id, recovery, this.now() + DAY);
					delete account.passwordReset;
					account.disabled = true;
				} else
					throw new AccountError(400, 'Ação inválida.');
				if (action === 'disable') {
					for (const [key, session] of Object.entries(value.sessions))
						if (session.id === user.id)
							delete value.sessions[key];
				}
			}
			return action === 'recover' ? { recovery, expires: this.now() + DAY } : { success: true };
		}, true, !badgeAction);
		if (action === 'disable' || action === 'recover') for (const user of users) revokeLive(user.id);
		return result;
	}
	async recover(token: unknown, password: unknown) {
		if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token))
			throw new AccountError(401, 'Recuperação inválida.');
		const key = hash(token);
		const { value } = await this.read();
		const pending = value.recoveries[key];
		if (!pending || pending.expires <= this.now()) throw new AccountError(401, 'Recuperação inválida.');
		const account = value.accounts[pending.id];
		if (account?.passwordReset === key && await matches(password, account.password)) {
			throw new AccountError(400, 'Escolha uma senha diferente da anterior.');
		}
		const encoded = await passwordHash(password);
		return this.change(value => {
			const recovery = value.recoveries[key];
			if (!recovery || recovery.expires <= this.now())
				throw new AccountError(401, 'Recuperação inválida.');
			const account = value.accounts[recovery.id];
			if (!account || (account.passwordReset && account.passwordReset !== key)) {
				throw new AccountError(401, 'Recuperação inválida.');
			}
			delete value.recoveries[key];
			const reset = account.passwordReset === key;
			delete account.passwordReset;
			if (!account.password) account.registeredAt = new Date(this.now()).toISOString();
			account.password = encoded;
			if (!reset) account.disabled = false;
			for (const [key, session] of Object.entries(value.sessions))
				if (session.id === recovery.id)
					delete value.sessions[key];
			return account.disabled ? { disabled: true } : this.issue(value, recovery.id);
		}, true);
	}
}
function revokeLive(id?: string, sessionHash?: string) {
	if (!global.Users) return;
	for (const connection of Users.connections.values()) {
		const proof = connection.copaSession;
		if (proof && (!id || proof.id === id) && (!sessionHash || proof.session === sessionHash)) connection.destroy();
	}
}
export const copaAccounts = new CopaAccounts();
const rates = new Map<string, {
	count: number,
	reset: number,
}>();
function allow(key: string, max: number) {
	const now = Date.now();
	for (const [id, entry] of rates)
		if (entry.reset <= now)
			rates.delete(id);
	const entry = rates.get(key);
	if (!entry) {
		if (rates.size >= 10000)
			return false;
		rates.set(key, { count: 1, reset: now + 15 * 60000 });
		return true;
	}
	return ++entry.count <= max;
}
export function handleAccountRequest(req: IncomingMessage, res: ServerResponse, service = copaAccounts): boolean {
	const path = (req.url || '').split('?')[0];
	const avatar = /^\/avatars\/(copa-avatar-[a-z0-9][a-z0-9-]{0,31}\.png)$/.exec(path);
	if (Config.copaRinhaSingleFormat && req.method === 'GET' && avatar) {
		const id = COPA_AVATAR_FILE.exec(avatar[1])![1];
		const params = new URLSearchParams(req.url?.split('?')[1]);
		res.setHeader('X-Content-Type-Options', 'nosniff');
		res.setHeader('Access-Control-Allow-Origin', '*');
		void (async () => {
			try {
				const entry = await service.publicAvatar(id, params.get('v') || undefined);
				const crop = params.get('crop') === '1';
				if (!entry) return res.writeHead(404, { 'Cache-Control': 'no-store' }).end();
				const etag = `"${entry.revision}${crop ? '-crop' : ''}"`;
				const headers = { 'Cache-Control': 'public, max-age=60', ETag: etag };
				if (req.headers['if-none-match'] === etag) return res.writeHead(304, headers).end();
				const body = crop ? JSON.stringify(entry.crop) : await service.readCatalogAvatar(id, entry.revision);
				if (!body) return res.writeHead(404, { 'Cache-Control': 'no-store' }).end();
				res.writeHead(200, { ...headers, 'Content-Type': crop ? 'application/json' : 'image/png' }).end(body);
			} catch {
				res.writeHead(503, { 'Cache-Control': 'no-store' }).end();
			}
		})();
		return true;
	}
	if (!path.startsWith('/copa-rinha/accounts/'))
		return false;
	res.setHeader('Cache-Control', 'no-store');
	res.setHeader('Content-Type', 'application/json');
	res.setHeader('X-Content-Type-Options', 'nosniff');
	res.setHeader('Referrer-Policy', 'no-referrer');
	res.setHeader('Vary', 'Origin');
	const origin = req.headers.origin;
	const allowed = origin === CLIENT ||
		origin === `https://${String(req.headers.host)}` ||
		(!!origin && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin) && !process.env.RENDER);
	if (allowed && origin)
		res.setHeader('Access-Control-Allow-Origin', origin);
	if (req.method === 'OPTIONS' && allowed) {
		res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
		res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
		res.statusCode = 204;
		res.end();
		return true;
	}
	const reply = (status: number, value: unknown) => { res.statusCode = status; res.end(JSON.stringify(value)); };
	const photo = /^\/copa-rinha\/accounts\/photos\/([a-z0-9]{1,18})\.jpg$/.exec(path);
	if (Config.copaRinhaSingleFormat && req.method === 'GET' && photo) {
		void (async () => {
			try {
				const version = new URLSearchParams(req.url?.split('?')[1]).get('v');
				if (!version || !/^[a-zA-Z0-9_-]{43}$/.test(version)) return reply(404, {});
				const storageId = await service.photoStorageId(photo[1], version);
				if (!storageId) return reply(404, {});
				const bytes = await readCopaPhoto(storageId, version);
				res.setHeader('Cache-Control', 'public, max-age=10');
				if (!bytes) return reply(404, {});
				res.setHeader('Content-Type', 'image/jpeg');
				res.end(bytes);
			} catch {
				reply(503, {});
			}
		})();
		return true;
	}
	if (Config.copaRinhaSingleFormat && req.method === 'GET' && allowed && path === '/copa-rinha/accounts/tournaments') {
		void service.nicknameAliases().then(aliases =>
			Promise.all([copaTournaments.list(aliases), service.publicMembers()])).then(([tournaments, members]) => {
			reply(200, { tournaments, members });
		}, () => reply(503, { error: 'Torneios temporariamente indisponíveis.' }));
		return true;
	}

	if (!Config.copaRinhaSingleFormat ||
		!allowed ||
		req.method !== 'POST' ||
		!(req.headers['content-type'] ||
			'').startsWith('application/json')) {
		reply(403, { error: 'Solicitação não permitida.' });
		return true;
	}
	// Decode UTF-8 across transport chunks before parsing password JSON.
	req.setEncoding('utf8');
	const bodyLimit = path === '/copa-rinha/accounts/photo' ? 176000 :
		path === '/copa-rinha/accounts/save-profile' ? 185000 :
		path === '/copa-rinha/accounts/admin' ? 70000 :
		path === '/copa-rinha/accounts/edit-trainer' ? 10240 : 8192;
	let body = '', oversized = false;
	req.on('data', chunk => {
		if (!oversized) {
			body += chunk;
			if (Buffer.byteLength(body) > bodyLimit) {
				oversized = true;
				body = '';
			}
		}
	});
	req.on('end', () => {
		void (async () => {
			try {
				if (oversized)
					throw new AccountError(413, 'Solicitação muito grande.');
				if (!allow(`ip:${req.socket.remoteAddress || ''}`, 120))
					throw new AccountError(429, 'Muitas solicitações. Aguarde 15 minutos.');
				let data;
				try { data = JSON.parse(body); } catch { throw new AccountError(400, 'Solicitação inválida.'); }
				if (!data || typeof data !== 'object' || Array.isArray(data)) throw new AccountError(400, 'Solicitação inválida.');
				const action = path.slice('/copa-rinha/accounts/'.length);
				const token = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : undefined;
				let result;
				if (action === 'admin') {
					const key = process.env.COPA_RINHA_ADMIN_KEY;
					if (!key || key.length < 43 || !token || !timingSafeEqual(Buffer.from(hash(key)), Buffer.from(hash(token))))
						throw new AccountError(403, 'Acesso administrativo negado.');
					if (data.action === 'preview-delete-account' || data.action === 'delete-account') {
						if (data.action === 'delete-account' && typeof data.confirmation !== 'string') {
							throw new AccountError(400, 'Confirmação obrigatória.');
						}
						result = await service.deleteAccount({
							source: data.source, nickname: data.nickname,
							confirmation: data.action === 'delete-account' ? data.confirmation : undefined,
						});
					} else if (data.action === 'preview-password-reset' || data.action === 'reset-password') {
						const reset = data.action === 'reset-password';
						if (reset && typeof data.confirmation !== 'string') {
							throw new AccountError(400, 'Confirmação obrigatória.');
						}
						result = await service.resetPassword(data.source, reset ? data.confirmation : undefined);
					} else if (data.action === 'preview-nickname' || data.action === 'change-nickname') {
						if (data.action === 'change-nickname' && typeof data.confirmation !== 'string') {
							throw new AccountError(400, 'Confirmação obrigatória.');
						}
						result = await service.changeNickname({
							source: data.source, nickname: data.nickname,
							confirmation: data.action === 'change-nickname' ? data.confirmation : undefined,
						});
					} else if (['list-avatars', 'create-avatar', 'update-avatar', 'delete-avatar'].includes(data.action)) {
						result = await service.manageAvatars(data.action, data);
					} else if (data.action === 'tournaments-auth') {
						result = { authorized: true };
					} else if (data.action === 'save-tournament') {
						result = await copaTournaments.save(data.tournament, async () =>
							new Set((await service.publicMembers()).map(member => member.id)), await service.nicknameAliases());
					} else if (data.action === 'get-trainer' || data.action === 'save-trainer') {
						result = await service.admin(data.action, data.name, data.profile);
					} else {
						result = await service.admin(data.action, data.names, Object.hasOwn(data, 'regions') ? data.regions : data.region);
					}
				} else if (action === 'grant')
					result = await service.grant(token, data.challenge);
				else if (action === 'profile') {
					const { id } = nameOf(data.name);
					const current = (await service.nicknameAliases()).get(id) || id;
					const member = (await service.publicMembers()).find(entry => entry.id === current);
					result = { member: member || null };
				} else if (action === 'trainer') {
					result = { trainer: await service.trainer(data.name) };
				} else if (action === 'campaign-history') {
					result = { campaigns: await service.campaignHistory(data.name) };
				} else if (action === 'edit-campaign-history') {
					result = { campaigns: await service.editCampaignHistory(token, data.name, data.action, data.campaign) };
				} else if (action === 'photo') {
					result = await service.setPhoto(token, data.photo);
				} else if (action === 'nickname-color') {
					result = await service.setNicknameColor(token, data.color);
				} else if (action === 'save-profile') {
					result = await service.setTrainer(token, data.card, data.photo, data);
				} else if (action === 'edit-trainer') {
					result = await service.setTrainer(token, data.card);
				} else if (action === 'partner')
					result = await service.setPartner(token, data.partner);
				else if (action === 'logout')
					result = await service.logout(token);
				else if (action === 'recover')
					result = await service.recover(data.recovery, data.password);
				else if (action === 'login' || action === 'register') {
					const { id } = nameOf(data.name);
					if (!allow(`account:${id}`, 10) || !allow(`auth:${req.socket.remoteAddress || ''}`, 30))
						throw new AccountError(429, 'Muitas tentativas. Aguarde 15 minutos.');
					result = await service.authenticate(action, data.name, data.password);
				} else
					throw new AccountError(404, 'Operação desconhecida.');
				reply(200, result);
			} catch (error) {
				reply(error instanceof AccountError ? error.status : 503, {
					error: error instanceof AccountError ? error.message : 'Contas temporariamente indisponíveis.' });
			}
		})();
	});
	return true;
}
