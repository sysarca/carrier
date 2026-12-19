// The first-sign-in tour: /auth/me says whether the account has seen it, and
// POST /auth/onboarded records that it has, for that account only.

const { startApp } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const auth = require('../auth');

const PASSWORD = 'dummy-account-password';

test('the tour is shown once per account', async (context) => {
    const passwordHash = await auth.hashPassword(PASSWORD);
    auth.saveUsers([
        { username: 'tour-admin', passwordHash, groups: ['admins'] },
        { username: 'tour-user', passwordHash, groups: [] },
    ]);
    const app = await startApp(() => {}, { useAuth: true });
    context.after(app.close);

    const as = (username) => ({ Authorization: `Bearer ${auth.createToken(username)}` });
    const onboarded = async (username) => (await app.request('GET', '/auth/me', undefined, as(username))).json.onboarded;

    assert.equal(await onboarded('tour-admin'), false, 'a new account has not seen the tour');
    assert.equal(await onboarded('tour-user'), false);

    assert.equal((await app.request('POST', '/auth/onboarded', undefined, as('tour-admin'))).status, 200);
    assert.equal(await onboarded('tour-admin'), true, 'seen after finishing or skipping it');
    assert.equal(await onboarded('tour-user'), false, 'other accounts are not affected');

    const firstSeen = auth.loadUsers().find(user => user.username === 'tour-admin').onboardedAt;
    assert.equal((await app.request('POST', '/auth/onboarded', undefined, as('tour-admin'))).status, 200);
    assert.equal(auth.loadUsers().find(user => user.username === 'tour-admin').onboardedAt, firstSeen,
        'taking it again from Help keeps the first time');

    assert.equal((await app.request('POST', '/auth/onboarded')).status, 401, 'needs a signed-in account');
});
