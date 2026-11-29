/** Copa Rinha tournament storage, independent of Showdown's tournament rooms. */
import { randomUUID } from 'crypto';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { AccountError } from './copa-accounts';

type Pair<T> = [T, T];
interface Match {
	players: Pair<string>;
	score: Pair<number | null>;
	winner: string;
}
interface DirectMatch extends Match {
	balance: Pair<number | null>;
}
interface Tournament {
	id: string;
	revision: string;
	name: string;
	season: string;
	startsAt: string;
	status: 'scheduled' | 'active' | 'closed';
	direct: DirectMatch[];
	tiebreak: string;
	tieOrder: string[];
	qualified: string[];
	bracket: Match[];
}
interface Catalog {
	version: 1;
	tournaments: Tournament[];
}
const key = 'copa-tournaments/v1/catalog.json';
const photoKey = (id: string, version: string) => `copa-tournaments/v1/photos/${id}/${version}.jpg`;
const maxCatalogSize = 1024 * 1024;
export const maxCopaPhotoSize = 128 * 1024;
const invalid = (message: string): never => { throw new AccountError(400, message); };
const unavailable = () => new AccountError(503, 'Torneios temporariamente indisponíveis.');
let connection: { client: S3Client, bucket: string } | undefined;
function storage() {
	if (connection) return connection;
	const {
		R2_ENDPOINT: endpoint, R2_BUCKET: bucket,
		R2_ACCESS_KEY_ID: accessKeyId, R2_SECRET_ACCESS_KEY: secretAccessKey,
	} = process.env;
	if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) throw unavailable();
	const client = new S3Client({
		region: 'auto', endpoint, credentials: { accessKeyId, secretAccessKey }, forcePathStyle: true,
	});
	return (connection = { client, bucket });
}

function missing(error: any) {
	return error.name === 'NoSuchKey' || error.$metadata?.httpStatusCode === 404;
}

export interface CopaTournamentStore {
	read(): Promise<{ value: Catalog, etag?: string }>;
	write(value: Catalog, etag?: string): Promise<void>;
}
const r2: CopaTournamentStore = {
	async read() {
		const { client, bucket } = storage();
		try {
			const output = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
			if (!output.Body || !output.ETag || (output.ContentLength || 0) > maxCatalogSize) throw unavailable();
			const body = await output.Body.transformToString();
			if (Buffer.byteLength(body) > maxCatalogSize) throw unavailable();
			const value = JSON.parse(body) as Catalog;
			if (value.version !== 1 || !Array.isArray(value.tournaments)) throw unavailable();
			return { value, etag: output.ETag };
		} catch (error) {
			if (missing(error)) return { value: { version: 1, tournaments: [] } };
			throw unavailable();
		}
	},
	async write(value, etag) {
		const { client, bucket } = storage();
		await client.send(new PutObjectCommand({
			Bucket: bucket, Key: key, ContentType: 'application/json', Body: JSON.stringify(value),
			...(etag ? { IfMatch: etag } : { IfNoneMatch: '*' }),
		}));
	},
};

function text(value: unknown, max: number, field: string, required = true) {
	if (typeof value !== 'string' || value.length > max || (required && !value.trim()) ||
		[...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return invalid(`${field} inválido.`);
	return value.trim();
}

function pair<T>(value: unknown, parse: (entry: unknown) => T): Pair<T> {
	if (!Array.isArray(value) || value.length !== 2) return invalid('Confronto inválido.');
	return [parse(value[0]), parse(value[1])];
}

function number(value: unknown, min: number) {
	if (value === null) return null;
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > 9999) {
		return invalid('Placar ou saldo inválido.');
	}
	return value;
}

function matches<T>(value: unknown, count: number, parse: (entry: Match & Partial<DirectMatch>) => T): T[] {
	if (!Array.isArray(value) || value.length !== count || value.some(entry => !entry || typeof entry !== 'object')) {
		return invalid('Quantidade de confrontos inválida.');
	}
	return value.map(parse);
}

function advance(bracket: Match[], previous: Match[]) {
	// Compare confirmed winners in bracket order so a correction invalidates all dependent results.
	for (const [source, match] of bracket.entries()) {
		const oldWinner = previous[source]?.winner || '';
		if (source === 6 || match.winner === oldWinner) continue;
		const target = bracket[4 + Math.floor(source / 2)];
		const slot = source % 2;
		if (target.players[slot] === match.winner) continue;
		if (match.winner || target.players[slot] === oldWinner) {
			target.players[slot] = match.winner;
			target.score = [null, null];
			target.winner = '';
		}
	}
}

function validate(
	input: unknown, registered: ReadonlySet<string>, old: Tournament | undefined, aliases: ReadonlyMap<string, string>
): Tournament {
	const data = input as Partial<Tournament>;
	const known = new Set([...registered, ...old?.direct.flatMap(match => match.players) || [],
		...old?.bracket.flatMap(match => match.players) || []]);
	const player = (value: unknown) => {
		if (typeof value === 'string') {
			const id = aliases.get(value) || value;
			if (!id || known.has(id)) return id;
		}
		return invalid('Selecione contas cadastradas.');
	};
	const match = (entry: Match): Match => {
		const players = pair(entry.players, player);
		const score = pair(entry.score, value => number(value, 0));
		const winner = player(entry.winner);
		if (players[0] && players[0] === players[1] ||
			winner && (!players.every(Boolean) || !players.includes(winner) || score.includes(null))) {
			return invalid('Confira os participantes e placares do confronto.');
		}
		return { players, score, winner };
	};
	const direct = matches(data.direct, 10, entry => ({
		...match(entry), balance: pair(entry.balance, value => number(value, -9999)),
	}));
	const entrants = direct.flatMap(entry => entry.players).filter(Boolean);
	if (new Set(entrants).size !== entrants.length) return invalid('Uma conta ocupa apenas uma vaga na primeira etapa.');
	const select = (value: unknown, limit: number) => {
		const ids = Array.isArray(value) ? value.map(player) : [];
		if (!Array.isArray(value) || ids.length > limit ||
			ids.some(id => !entrants.includes(id)) || new Set(ids).size !== ids.length) {
			return invalid('Seleção de participantes inválida.');
		}
		return ids;
	};
	const qualified = select(data.qualified, 8);
	const tieOrder = select(data.tieOrder, 20);
	const bracket = matches(data.bracket, 7, match);
	advance(bracket, old?.bracket || []);
	for (const [from, to] of [[0, 4], [4, 6], [6, 7]]) {
		const ids = bracket.slice(from, to).flatMap(entry => entry.players).filter(Boolean);
		if (ids.length !== new Set(ids).size) return invalid('Uma conta ocupa apenas uma vaga por rodada.');
	}
	const status = data.status;
	if (status !== 'scheduled' && status !== 'active' && status !== 'closed') return invalid('Situação inválida.');
	if (typeof data.startsAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(data.startsAt) ||
		!Number.isFinite(Date.parse(data.startsAt))) return invalid('Data e horário inválidos.');
	return {
		id: old?.id || randomUUID(), revision: randomUUID(),
		name: text(data.name, 90, 'Nome'), season: text(data.season, 50, 'Temporada'), startsAt: data.startsAt, status,
		direct, qualified, tieOrder, tiebreak: text(data.tiebreak, 300, 'Critério de desempate', false), bracket,
	};
}

function resolveParticipants(tournament: Tournament, aliases: ReadonlyMap<string, string>): Tournament {
	if (!aliases.size) return tournament;
	const resolve = (id: string) => aliases.get(id) || id;
	const match = <T extends Match>(entry: T): T => ({
		...entry, players: [resolve(entry.players[0]), resolve(entry.players[1])], winner: resolve(entry.winner),
	});
	return {
		...tournament, direct: tournament.direct.map(match), bracket: tournament.bracket.map(match),
		tieOrder: tournament.tieOrder.map(resolve), qualified: tournament.qualified.map(resolve),
	};
}

export class CopaTournaments {
	private cache?: { until: number, result: ReturnType<CopaTournamentStore['read']> };
	private store: CopaTournamentStore;
	private now: () => number;
	constructor(store = r2, now = () => Date.now()) {
		this.store = store;
		this.now = now;
	}

	async list(aliases: ReadonlyMap<string, string> = new Map()) {
		if (!this.cache || this.cache.until <= this.now()) {
			const result = this.store.read();
			this.cache = { until: this.now() + 4000, result };
			void result.catch(() => {
				if (this.cache?.result === result) this.cache = undefined;
			});
		}
		return (await this.cache.result).value.tournaments.map(entry => resolveParticipants(entry, aliases));
	}

	async hasParticipantReferences(ids: ReadonlySet<string>) {
		const { value } = await this.store.read();
		return value.tournaments.some(tournament =>
			[...tournament.direct, ...tournament.bracket].some(match =>
				match.players.some(player => ids.has(player)) || ids.has(match.winner)) ||
			tournament.qualified.some(player => ids.has(player)) || tournament.tieOrder.some(player => ids.has(player)));
	}

	async save(
		input: unknown, getRegistered: () => Promise<ReadonlySet<string>>, aliases: ReadonlyMap<string, string> = new Map()
	) {
		if (!input || typeof input !== 'object') return invalid('Campeonato inválido.');
		const { id, revision } = input as Partial<Tournament>;
		const { value, etag } = await this.store.read();
		const old = value.tournaments.find(entry => entry.id === id);
		if (id !== '' && (!old || old.revision !== revision)) {
			throw new AccountError(409, 'O campeonato mudou. Reabra o editor antes de salvar.');
		}
		const next = validate(input, await getRegistered(), old && resolveParticipants(old, aliases), aliases);
		const tournaments = old ? value.tournaments.map(entry => entry.id === id ? next : entry) :
			[next, ...value.tournaments];
		const updated: Catalog = { version: 1, tournaments };
		if (Buffer.byteLength(JSON.stringify(updated)) > maxCatalogSize) throw unavailable();
		try {
			await this.store.write(updated, etag);
		} catch (error: any) {
			if ([409, 412].includes(error.$metadata?.httpStatusCode)) {
				throw new AccountError(409, 'Outra alteração foi salva. Reabra o editor.');
			}
			throw unavailable();
		}
		this.cache = undefined;
		return next;
	}
}
export const copaTournaments = new CopaTournaments();

export async function writeCopaPhoto(id: string, version: string, bytes: Buffer | null) {
	const { client, bucket } = storage();
	const address = { Bucket: bucket, Key: photoKey(id, version) };
	await client.send(bytes ? new PutObjectCommand({
		...address, Body: bytes, ContentType: 'image/jpeg',
	}) : new DeleteObjectCommand(address));
}
export async function readCopaPhoto(id: string, version: string) {
	const { client, bucket } = storage();
	try {
		const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: photoKey(id, version) }));
		if (!result.Body || (result.ContentLength || 0) > maxCopaPhotoSize) throw unavailable();
		const bytes = await result.Body.transformToByteArray();
		if (bytes.length > maxCopaPhotoSize) throw unavailable();
		return bytes;
	} catch (error) {
		if (missing(error)) return null;
		throw error;
	}
}
