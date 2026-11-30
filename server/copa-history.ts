/** Individual campaign history, independent of competitive trainer cards. */
import { randomUUID } from 'crypto';
import { type S3Client, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { AccountError } from './copa-accounts';

const games = new Set([
	'red', 'green', 'blue', 'yellow', 'gold', 'silver', 'crystal',
	'ruby', 'sapphire', 'firered', 'leafgreen', 'emerald', 'diamond', 'pearl',
	'platinum', 'heartgold', 'soulsilver', 'black', 'white', 'black2', 'white2',
	'x', 'y', 'omegaruby', 'alphasapphire', 'sun', 'moon', 'ultrasun',
	'ultramoon', 'letsgopikachu', 'letsgoeevee', 'sword', 'shield', 'brilliantdiamond', 'shiningpearl',
	'legendsarceus', 'scarlet', 'violet', 'legendsza',
]);
interface CampaignPokemon {
	species: string;
	shiny: boolean;
	nickname: string;
	crop: { x: number, y: number, zoom: number };
}
interface Campaign {
	id: string;
	revision: string;
	game: string;
	number: number;
	date: string;
	team: (CampaignPokemon | null)[];
}
interface HistoryDocument {
	version: 1;
	campaigns: Campaign[];
	sequence: Record<string, number>;
}
export interface CopaHistoryStorage {
	read(id: string): Promise<{ value: HistoryDocument, etag?: string }>;
	write(id: string, value: HistoryDocument, etag?: string): Promise<void>;
}
const prefix = 'copa-accounts/private/campaigns/v1/';
const unavailable = () => new AccountError(503, 'Histórico temporariamente indisponível.');
export function createCopaHistoryStorage(client: S3Client, bucket: string): CopaHistoryStorage {
	return {
		async read(id) {
			try {
				const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: prefix + id + '.json' }));
				if (!result.Body || !result.ETag || (result.ContentLength || 0) > 262144) throw unavailable();
				const body = await result.Body.transformToString();
				if (Buffer.byteLength(body) > 262144) throw unavailable();
				const value = JSON.parse(body) as HistoryDocument;
				if (value.version !== 1 || !Array.isArray(value.campaigns) || !value.sequence) throw unavailable();
				return { value, etag: result.ETag };
			} catch (error: any) {
				if (error.name === 'NoSuchKey' || error.$metadata?.httpStatusCode === 404) {
					return { value: { version: 1, campaigns: [], sequence: {} } };
				}
				throw unavailable();
			}
		},
		async write(id, value, etag) {
			await client.send(new PutObjectCommand({
				Bucket: bucket, Key: prefix + id + '.json', ContentType: 'application/json', Body: JSON.stringify(value),
				...(etag ? { IfMatch: etag } : { IfNoneMatch: '*' }),
			}));
		},
	};
}

function validAxis(value: unknown, min: number, max: number): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}
function slot(input: unknown, validatePokemon: (input: unknown) => Pick<CampaignPokemon, 'species' | 'shiny'>) {
	if (input === null) return null;
	const pokemon = validatePokemon(input);
	const { nickname, crop } = input as Partial<CampaignPokemon>;
	if (typeof nickname !== 'string' || nickname.length > 24 || [...nickname].some(c => {
		const code = c.charCodeAt(0);
		return code < 32 || code === 127 || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
	}) || !validAxis(crop?.x, -1, 1) || !validAxis(crop?.y, -1, 1) || !validAxis(crop?.zoom, 1, 4)) {
		throw new AccountError(400, 'Apelido ou enquadramento inválido.');
	}
	return { ...pokemon, nickname: nickname.trim(), crop: { x: crop.x, y: crop.y, zoom: crop.zoom } };
}
function dateOf(date: unknown) {
	if (date === '') return date;
	if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000')) {
		throw new AccountError(400, 'Data de conclusão inválida.');
	}
	const parsed = new Date(date + 'T00:00:00Z');
	if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
		throw new AccountError(400, 'Data de conclusão inválida.');
	}
	return date;
}

export function prepareCopaCampaign(
	action: unknown, input: unknown, validatePokemon: (input: unknown) => Pick<CampaignPokemon, 'species' | 'shiny'>
) {
	const data = input as Partial<Campaign>;
	if (action !== 'save' && action !== 'delete' || !data || typeof data !== 'object' ||
		typeof data.id !== 'string' || !/^[0-9a-f-]{36}$/.test(data.id) ||
		typeof data.revision !== 'string' || (data.revision && !/^[0-9a-f-]{36}$/.test(data.revision)) ||
		(action === 'delete' && !data.revision)) {
		throw new AccountError(400, 'Operação de campanha inválida.');
	}
	if (action === 'delete') return { action, id: data.id, revision: data.revision } as const;
	if (typeof data.game !== 'string' || !games.has(data.game) || !Array.isArray(data.team) ||
		data.team.length !== 6 || !data.team.some(pokemon => pokemon !== null)) {
		throw new AccountError(400, 'Escolha um jogo e preencha pelo menos uma das seis vagas.');
	}
	return {
		action, id: data.id, revision: data.revision, game: data.game,
		date: dateOf(data.date), team: data.team.map(entry => slot(entry, validatePokemon)),
	} as const;
}

export async function mutateCopaHistory(
	storage: CopaHistoryStorage, historyId: string, mutation: ReturnType<typeof prepareCopaCampaign>
) {
	for (let attempt = 0; attempt < 6; attempt++) {
		const { value, etag } = await storage.read(historyId);
		const previous = value.campaigns.find(campaign => campaign.id === mutation.id);
		if (mutation.action === 'save' && !mutation.revision && previous &&
			previous.game === mutation.game && previous.date === mutation.date &&
			JSON.stringify(previous.team) === JSON.stringify(mutation.team)) return value.campaigns;
		if (mutation.revision ? previous?.revision !== mutation.revision : !!previous) {
			throw new AccountError(409, 'Esta campanha mudou. Reabra o histórico e tente novamente.');
		}
		if (mutation.action === 'delete') {
			value.campaigns = value.campaigns.filter(campaign => campaign.id !== mutation.id);
		} else {
			if (!previous && value.campaigns.length >= 100) throw new AccountError(400, 'Limite de 100 campanhas atingido.');
			const { game, date, team } = mutation;
			const number = previous?.game === game ? previous.number : (value.sequence[game] || 0) + 1;
			value.sequence[game] = Math.max(value.sequence[game] || 0, number);
			const next = { id: mutation.id, revision: randomUUID(), game, number, date, team };
			value.campaigns = previous ? value.campaigns.map(entry => entry.id === previous.id ? next : entry) :
				[...value.campaigns, next];
		}
		try {
			await storage.write(historyId, value, etag);
			return value.campaigns;
		} catch (error: any) {
			if (![409, 412].includes(error.$metadata?.httpStatusCode)) throw unavailable();
		}
	}
	throw new AccountError(409, 'Outra alteração está em andamento. Tente novamente.');
}
