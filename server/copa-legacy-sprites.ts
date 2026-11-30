/** Canvas-safe access to the same public Pokémon sprites used by Legado. */
import type { IncomingMessage, ServerResponse } from 'http';

const spritePath = /^\/copa-rinha\/legacy-sprites\/(gen5(?:-shiny)?)\/([a-z0-9][a-z0-9-]{0,63}\.png)$/;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const maxSpriteBytes = 256 * 1024;

export function handleCopaLegacySprite(req: IncomingMessage, res: ServerResponse, fetchSprite = globalThis.fetch) {
	if (!Config.copaRinhaSingleFormat || req.method !== 'GET') return false;
	const match = spritePath.exec(req.url || '');
	if (!match) return false;
	const url = `https://play.pokemonshowdown.com/sprites/${match[1]}/${match[2]}`;

	void (async () => {
		try {
			const upstream = await fetchSprite(url, { redirect: 'error', signal: AbortSignal.timeout(6000) });
			if (!upstream.ok || !upstream.body) {
				await upstream.body?.cancel();
				res.writeHead(upstream.status === 404 ? 404 : 502).end();
				return;
			}
			const reader = upstream.body.getReader();
			const chunks: Uint8Array[] = [];
			let size = 0;
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				size += value.byteLength;
				if (size > maxSpriteBytes) {
					await reader.cancel();
					res.writeHead(502).end();
					return;
				}
				chunks.push(value);
			}
			const image = Buffer.concat(chunks, size);
			if (!image.subarray(0, 8).equals(pngSignature)) {
				res.writeHead(502).end();
				return;
			}
			res.writeHead(200, {
				'Access-Control-Allow-Origin': '*',
				'Cache-Control': 'public, max-age=86400',
				'Content-Type': 'image/png',
				'X-Content-Type-Options': 'nosniff',
			}).end(image);
		} catch {
			res.writeHead(502).end();
		}
	})();
	return true;
}
