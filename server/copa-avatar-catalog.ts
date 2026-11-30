import { createHash } from 'crypto';
import { inflateSync } from 'zlib';
import { PNG } from 'pngjs';

export const COPA_AVATAR_SIZE = 50_000;
export const COPA_AVATAR_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const COPA_AVATAR_FILE = /^copa-avatar-([a-z0-9][a-z0-9-]{0,31})\.png$/;
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
type Crop = [number, number, number, number, number, number, [number, number, number][]];
export interface CopaAvatarEntry {
	name: string;
	revision: string;
	crop: Crop;
	retired?: true;
}
export const copaAvatarFile = (id: string) => `copa-avatar-${id}.png`;
export const copaAvatarObject = (id: string, revision: string) => `copa-avatars/v1/${id}/${revision}.png`;

export function prepareCopaAvatar(input: unknown) {
	if (typeof input !== 'string' || input.length > Math.ceil(COPA_AVATAR_SIZE / 3) * 4 ||
		!/^[A-Za-z0-9+/]+={0,2}$/.test(input)) {
		throw new Error('Envie um PNG de até 50 KB.');
	}
	const bytes = Buffer.from(input, 'base64');
	if (bytes.length > COPA_AVATAR_SIZE || bytes.toString('base64') !== input) {
		throw new Error('Envie um PNG de até 50 KB.');
	}
	if (bytes.length < 33 || !bytes.subarray(0, 8).equals(signature) ||
		bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') {
		throw new Error('O arquivo deve ser um PNG válido.');
	}
	if (bytes.readUInt32BE(16) !== 80 || bytes.readUInt32BE(20) !== 80) {
		throw new Error('O PNG deve ter exatamente 80 × 80 pixels.');
	}
	const compressed: Buffer[] = [];
	let ended = false;
	for (let offset = 8; offset + 12 <= bytes.length;) {
		const length = bytes.readUInt32BE(offset);
		const kind = bytes.toString('ascii', offset + 4, offset + 8);
		const end = offset + 12 + length;
		if (end > bytes.length) break;
		if (['acTL', 'fcTL', 'fdAT'].includes(kind)) throw new Error('Envie um PNG estático, sem animação.');
		if (kind === 'IDAT') compressed.push(bytes.subarray(offset + 8, end - 4));
		if (kind === 'IEND') {
			ended = length === 0 && end === bytes.length;
			break;
		}
		offset = end;
	}
	let image: PNG;
	try {
		if (!ended || !compressed.length) throw new Error('Incomplete PNG');
		// Bound decompression for every PNG, including Adam7 interlaced files.
		inflateSync(Buffer.concat(compressed), { maxOutputLength: 56_000 });
		image = PNG.sync.read(bytes, { checkCRC: true });
	} catch {
		throw new Error('O arquivo deve ser um PNG válido.');
	}
	const rows: Crop[6] = [];
	let left = 80, right = 0, transparent = false;
	for (let y = 0; y < 80; y++) {
		let start = 80, end = 0;
		for (let x = 0; x < 80; x++) {
			if (!image.data[(y * 80 + x) * 4 + 3]) {
				transparent = true;
				continue;
			}
			start = Math.min(start, x);
			end = x + 1;
		}
		if (end) {
			rows.push([y, start, end]);
			left = Math.min(left, start);
			right = Math.max(right, end);
		}
	}
	if (!transparent || !rows.length) throw new Error('O PNG precisa ter um sprite visível e fundo transparente.');
	const crop: Crop = [80, 80, left, right, rows[0][0], rows[rows.length - 1][0] + 1, rows];
	// Encode only the decoded pixels. Metadata and extraneous chunks never reach public storage.
	const clean = new PNG({ width: 80, height: 80 });
	clean.data = image.data;
	const png = PNG.sync.write(clean);
	return { png, crop, revision: createHash('sha256').update(png).digest('hex') };
}
