'use strict';
const assert = require('node:assert/strict');

describe('Copa avatar catalog', () => {
	it('suggests public variants and only the requesting player’s permitted specials', async () => {
		const { Avatars, crqHandlers } = require("../../dist/server/chat-commands/avatars");
		const previous = Config.copaRinhaSingleFormat;
		const user = { id: 'avatarcatalogtest', named: true, previousIDs: new Set() };
		const other = { id: 'avatarcatalogother', named: true, previousIDs: new Set() };
		Config.copaRinhaSingleFormat = true;
		Avatars.avatars[user.id] = { allowed: [null, '#catalog-special', 'local-costume.png'] };
		try {
			const catalog = await crqHandlers.copaavatars.call({}, '', user, true);
			assert(catalog.length > 1000);
			assert.equal(catalog.length, new Set(catalog).size);
			for (const name of catalog) assert.equal(Avatars.userCanUse(user, name), name);
			for (const name of ['acetrainer-gen3jp', 'marnie', '#catalog-special', 'local-costume.png', 'oguri-cap']) {
				assert(catalog.includes(name), name);
			}
			assert(!(await crqHandlers.copaavatars.call({}, '', other, true)).includes('#catalog-special'));
			assert.equal(await crqHandlers.copaavatars.call({}, '', user, false), null);
			assert.match(Avatars.src('oguri-cap'), /copa-rinha-client\.onrender\.com\/assets\/copa-rinha\/avatars\/oguri-cap\.png$/);
			Config.copaRinhaSingleFormat = false;
			assert.equal(Avatars.userCanUse(user, 'oguri-cap'), null);
			assert.equal(await crqHandlers.copaavatars.call({}, '', user, true), null);
		} finally {
			delete Avatars.avatars[user.id];
			Config.copaRinhaSingleFormat = previous;
		}
	});
	it('validates static sprites and generates silhouettes from the visible pixels', () => {
		const { PNG } = require('pngjs');
		const { prepareCopaAvatar } = require('../../dist/server/copa-avatar-catalog');
		const sprite = new PNG({ width: 80, height: 80 });
		sprite.data.fill(0);
		sprite.data.fill(255, (30 * 80 + 20) * 4, (30 * 80 + 23) * 4);
		const image = PNG.sync.write(sprite);
		assert.deepEqual(prepareCopaAvatar(image.toString('base64')).crop, [80, 80, 20, 23, 30, 31, [[30, 20, 23]]]);
		const fakeAnimation = Buffer.concat([image.subarray(0, 33), Buffer.from('000000006163544c00000000', 'hex'), image.subarray(33)]);
		assert.throws(() => prepareCopaAvatar(fakeAnimation.toString('base64')), /estático/);
		assert.throws(() => prepareCopaAvatar(Buffer.alloc(50001).toString('base64')), /50 KB/);
		const badCRC = Buffer.from(image);
		badCRC[32] ^= 1;
		assert.throws(() => prepareCopaAvatar(badCRC.toString('base64')), /PNG válido/);
		assert.throws(() => prepareCopaAvatar(PNG.sync.write(new PNG({ width: 16, height: 80 })).toString('base64')), /80 × 80/);
		sprite.data.fill(255);
		assert.throws(() => prepareCopaAvatar(PNG.sync.write(sprite).toString('base64')), /fundo transparente/);
	});
	it('persists catalog selections through command and login, and keeps retired replay sprites available', async () => {
		const { PNG } = require('pngjs');
		const { CopaAccounts, copaAccounts, emptyRegistry } = require('../../dist/server/copa-accounts');
		const { commands, crqHandlers } = require('../../dist/server/chat-commands/avatars');
		const values = new Map();
		let registry = emptyRegistry();
		const store = {
			read: async () => ({ value: structuredClone(registry) }),
			write: async value => { registry = structuredClone(value); },
			putAvatar: async (key, bytes) => { values.set(key, bytes); },
			getAvatar: async key => values.get(key),
		};
		const service = new CopaAccounts(store);
		const login = await service.authenticate('register', 'Avatar QA', 'fixture password');
		await service.grant(login.token, '4|' + 'a'.repeat(256));
		const proof = await service.consume('a'.repeat(256), 'avatarqa');
		const png = new PNG({ width: 80, height: 80 });
		png.data.fill(0);
		png.data.fill(255, 3200, 3220);
		const id = 'sprite-qa', name = 'Sprite QA', image = PNG.sync.write(png).toString('base64');
		const wire = 'copa-avatar-sprite-qa.png';
		await service.manageAvatars('create-avatar', { id, name, image });
		await assert.rejects(service.manageAvatars('create-avatar', { id, name, image }), { status: 409 });
		const { avatars: [entry] } = await service.manageAvatars('list-avatars', {});
		const snapshot = { id, revision: entry.revision, currentName: entry.name };

		const { catalogAvatar, catalogAvatarNames, setAvatar } = copaAccounts;
		Object.assign(copaAccounts, {
			catalogAvatar: service.catalogAvatar.bind(service),
			catalogAvatarNames: service.catalogAvatarNames.bind(service),
			setAvatar: service.setAvatar.bind(service),
		});
		const previous = Config.copaRinhaSingleFormat;
		Config.copaRinhaSingleFormat = true;
		try {
			const context = { runBroadcast() {}, sendReply() {}, TL: ([value]) => value };
			const user = { id:'avatarqa', named:true, previousIDs:[], update() {} };
			const connection = { copaSession: proof, hasCopaSession: candidate => candidate === user };
			assert((await crqHandlers.copaavatars.call(context, '', user, true)).includes(wire));
			await commands.avatar.call(context, id, null, user, connection);
			assert.equal(user.avatar, wire);
			assert.equal(registry.accounts.avatarqa.avatar, wire);
			await assert.rejects(service.manageAvatars('delete-avatar', snapshot), { status: 409 });

			const restarted = new CopaAccounts(store);
			await restarted.grant(login.token, '4|' + 'b'.repeat(256));
			const restored = await restarted.consume('b'.repeat(256), 'avatarqa');
			assert.equal(restored.avatar, wire);
			assert(restored.catalogAvatar);
			await restarted.setAvatar(restored, 'oguri-cap');
			await restarted.manageAvatars('delete-avatar', snapshot);
			assert.deepEqual(await restarted.catalogAvatarNames(), []);
			assert.equal(await restarted.catalogAvatar(wire), null);
			assert(await restarted.publicAvatar(id));
			assert(await restarted.readCatalogAvatar(id, entry.revision));
		} finally {
			Object.assign(copaAccounts, { catalogAvatar, catalogAvatarNames, setAvatar });
			Config.copaRinhaSingleFormat = previous;
		}
	});
});
