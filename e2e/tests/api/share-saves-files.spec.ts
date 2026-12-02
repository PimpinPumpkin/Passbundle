// Moving an item into an organization, several at once, making one through
// /ciphers/create, and editing one save its files and the item together, or
// nothing (DESIGN.md, "Saving an item: everything or nothing"). These use real
// keys and real files, so each file says which key opens it after a save: the
// account's own, the organization's, or an item's own key.
import { randomBytes } from "node:crypto";

import { type APIRequestContext, expect, test } from "@playwright/test";

import {
  decrypt,
  encrypt,
  type RealAccount,
  realAccount,
  realCollection,
  realOrganization,
  type RealOrganization,
  type SymmetricKey,
} from "../support/vault-crypto";

import { Api } from "./support";

const TOO_LARGE = "This item is too large to save. Items can be up to 512 KB, not counting attachments.";
const CONTENTS = "The statement's contents, encrypted with the file's own key.";

async function ok(result: Promise<{ status: number; body: any }>) {
  const { status, body } = await result;
  expect(status, JSON.stringify(body)).toBe(200);
  return body;
}

/** Which of these keys opens a value, by name. */
function opener(value: string, keys: Record<string, SymmetricKey>): string {
  for (const [name, key] of Object.entries(keys)) {
    try {
      decrypt(key, value);
      return name;
    } catch {
      // Not this one.
    }
  }
  return "nothing";
}

type Owner = { owner: RealAccount; org: RealOrganization; team: string };

async function owner(request: APIRequestContext, name: string): Promise<Owner> {
  const owner = await realAccount(request, `${name}-owner`);
  const org = await realOrganization(request, owner, `Files ${name}`);
  const team = await realCollection(request, owner, org, "Team");
  return { owner, org, team };
}

/**
 * A personal login with a real file: the file's own key and name under the
 * account's key, as the apps keep a file of an item without a key of its own,
 * and its contents encrypted with the file's key.
 */
async function loginWithFile(api: Api, request: APIRequestContext, who: Owner, name: string) {
  const key = who.owner.userKey;
  const item = await ok(
    api.call(who.owner, "POST", "/api/ciphers", {
      type: 1,
      organizationId: null,
      encryptedFor: who.owner.userId,
      name: encrypt(key, name),
      notes: null,
      favorite: false,
      reprompt: 0,
      fields: [],
      login: { username: encrypt(key, "mia"), password: encrypt(key, "secret"), totp: null, uris: [] },
    }),
  );
  const fileKey = randomBytes(64);
  const contents = Buffer.from(encrypt(fileKey, CONTENTS));
  const declared = await ok(
    api.call(who.owner, "POST", `/api/ciphers/${item.id}/attachment/v2`, {
      key: encrypt(key, fileKey),
      fileName: encrypt(key, "statement.pdf"),
      fileSize: contents.length,
    }),
  );
  const uploaded = await request.fetch(`/api/ciphers/${item.id}/attachment/${declared.attachmentId}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${who.owner.token}` },
    multipart: { data: { name: "statement.pdf", mimeType: "application/octet-stream", buffer: contents } },
  });
  expect(uploaded.status(), await uploaded.text()).toBe(200);
  return { id: item.id as string, fileId: declared.attachmentId as string, fileKey };
}

/**
 * What the web vault sends to move one of them into the organization: the
 * item, and its file's name and key, all under the organization's key. `big`
 * makes it too large, which is checked after its file.
 */
function moving(who: Owner, login: { id: string; fileId: string; fileKey: Buffer }, name: string, big = false) {
  const key = who.org.key;
  return {
    id: login.id,
    type: 1,
    organizationId: who.org.id,
    encryptedFor: who.owner.userId,
    name: encrypt(key, name),
    notes: null,
    favorite: false,
    reprompt: 0,
    // Encrypting it again can make it larger: past the limit, it's refused
    // after its file's checks, where upstream had saved the file already.
    fields: big ? [{ type: 0, name: encrypt(key, "big"), value: encrypt(key, "x".repeat(530 * 1024)) }] : [],
    login: { username: encrypt(key, "mia"), password: encrypt(key, "secret"), totp: null, uris: [] },
    attachments2: { [login.fileId]: { fileName: encrypt(key, "statement.pdf"), key: encrypt(key, login.fileKey) } },
  };
}

/**
 * Which key opens the item's file: its key and its name as the server keeps
 * them, and its contents as it serves them.
 */
async function fileOpens(
  api: Api,
  request: APIRequestContext,
  who: Owner,
  id: string,
  keys: Record<string, SymmetricKey>,
) {
  const item = await ok(api.call(who.owner, "GET", `/api/ciphers/${id}`));
  const file = item.attachments[0];
  const by = opener(file.key, keys);
  if (by === "nothing") {
    return { by, name: opener(file.fileName, keys), contents: "can't be opened" };
  }
  const fileKey = decrypt(keys[by], file.key);
  const link = await ok(api.call(who.owner, "GET", `/api/ciphers/${id}/attachment/${file.id}`));
  const download = await request.get(link.url);
  expect(download.status()).toBe(200);
  return {
    by,
    name: decrypt(keys[by], file.fileName).toString(),
    contents: decrypt(fileKey, (await download.body()).toString()).toString(),
  };
}

/**
 * Everything the owner's apps sync, their revision date, and the
 * organization's items and shared folders, without the files' links, which
 * change. Lists with ids are in id order (the server's queries have none).
 */
async function everything(api: Api, who: Owner) {
  const vault = await ok(api.call(who.owner, "GET", "/api/sync?excludeDomains=true"));
  for (const item of vault.ciphers) {
    for (const file of item.attachments ?? []) {
      delete file.url;
    }
  }
  const items = await ok(api.call(who.owner, "GET", `/api/ciphers/organization-details?organizationId=${who.org.id}`));
  for (const item of items.data) {
    for (const file of item.attachments ?? []) {
      delete file.url;
    }
  }
  return {
    vault: inIdOrder(vault),
    revision: await ok(api.call(who.owner, "GET", "/api/accounts/revision-date")),
    organization: inIdOrder(items.data),
  };
}

function inIdOrder(value: any): any {
  if (Array.isArray(value)) {
    const each = value.map(inIdOrder);
    if (each.length > 0 && each.every((v) => typeof v === "string")) {
      return [...each].sort();
    }
    if (each.length > 0 && each.every((v) => v !== null && typeof v === "object" && typeof v.id === "string")) {
      return [...each].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }
    return each;
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, inIdOrder(v)]));
  }
  return value;
}

const opened = { by: "account", name: "statement.pdf", contents: CONTENTS };

test("a refused move leaves the item personal, out of the shared folder, and its file opening", async ({ request }) => {
  const api = new Api(request);
  const who = await owner(request, "move");
  const login = await loginWithFile(api, request, who, "Bank");
  const keys = { account: who.owner.userKey, organization: who.org.key };
  const before = await everything(api, who);

  const refused = await api.call(who.owner, "PUT", `/api/ciphers/${login.id}/share`, {
    cipher: moving(who, login, "Bank", true),
    collectionIds: [who.team],
  });
  const kept = await ok(api.call(who.owner, "GET", `/api/ciphers/${login.id}`));
  expect({
    answer: [refused.status, refused.body.message],
    organizationId: kept.organizationId,
    sharedFolders: kept.collectionIds,
    file: await fileOpens(api, request, who, login.id, keys),
  }).toEqual({ answer: [400, TOO_LARGE], organizationId: null, sharedFolders: [], file: opened });
  expect(await everything(api, who)).toEqual(before);

  // Moved: the organization's, in Team, its file under the organization's key.
  await ok(
    api.call(who.owner, "PUT", `/api/ciphers/${login.id}/share`, {
      cipher: moving(who, login, "Bank"),
      collectionIds: [who.team],
    }),
  );
  const item = await ok(api.call(who.owner, "GET", `/api/ciphers/${login.id}`));
  expect([item.organizationId, item.collectionIds]).toEqual([who.org.id, [who.team]]);
  expect(await fileOpens(api, request, who, login.id, keys)).toEqual({ ...opened, by: "organization" });

  // Put in a second shared folder the same way, now that it's the
  // organization's: refused, it's in Team only; then in both.
  const second = await realCollection(request, who.owner, who.org, "Second");
  const shared = await everything(api, who);
  const again = (big: boolean) => ({
    cipher: { ...moving(who, login, "Bank", big), lastKnownRevisionDate: item.revisionDate },
    collectionIds: [who.team, second],
  });
  const refusedAgain = await api.call(who.owner, "PUT", `/api/ciphers/${login.id}/share`, again(true));
  expect([refusedAgain.status, refusedAgain.body.message]).toEqual([400, TOO_LARGE]);
  expect(await everything(api, who)).toEqual(shared);
  await ok(api.call(who.owner, "PUT", `/api/ciphers/${login.id}/share`, again(false)));
  const both = await ok(api.call(who.owner, "GET", `/api/ciphers/${login.id}`));
  expect(both.collectionIds.sort()).toEqual([who.team, second].sort());
  expect(await fileOpens(api, request, who, login.id, keys)).toEqual({ ...opened, by: "organization" });
});

test("a refused bulk move moves nothing, and every file still opens", async ({ request }) => {
  const api = new Api(request);
  const who = await owner(request, "bulk");
  const logins = [
    await loginWithFile(api, request, who, "One"),
    await loginWithFile(api, request, who, "Two"),
    await loginWithFile(api, request, who, "Three"),
  ];
  const keys = { account: who.owner.userKey, organization: who.org.key };
  const before = await everything(api, who);

  // The last one too large, so the first two have passed every check.
  const ciphers = logins.map((login, i) => moving(who, login, `Item ${i}`, i === 2));
  const refused = await api.call(who.owner, "PUT", "/api/ciphers/share", { ciphers, collectionIds: [who.team] });
  const kept = [];
  for (const login of logins) {
    const item = await ok(api.call(who.owner, "GET", `/api/ciphers/${login.id}`));
    kept.push({ organizationId: item.organizationId, file: await fileOpens(api, request, who, login.id, keys) });
  }
  expect({ answer: [refused.status, refused.body.message], items: kept }).toEqual({
    answer: [400, TOO_LARGE],
    items: logins.map(() => ({ organizationId: null, file: opened })),
  });
  expect(await everything(api, who)).toEqual(before);

  const moved = await ok(
    api.call(who.owner, "PUT", "/api/ciphers/share", {
      ciphers: logins.map((login, i) => moving(who, login, `Item ${i}`)),
      collectionIds: [who.team],
    }),
  );
  expect(moved.data.map((c: any) => c.id).sort()).toEqual(logins.map((l) => l.id).sort());
  for (const login of logins) {
    const item = await ok(api.call(who.owner, "GET", `/api/ciphers/${login.id}`));
    expect([item.organizationId, item.collectionIds]).toEqual([who.org.id, [who.team]]);
    expect(await fileOpens(api, request, who, login.id, keys)).toEqual({ ...opened, by: "organization" });
  }
});

test("an edit refused after its file's new key leaves the file opening with the key it had", async ({ request }) => {
  const api = new Api(request);
  const who = await owner(request, "edit");
  const login = await loginWithFile(api, request, who, "Bank");
  const itemKey = randomBytes(64);
  const keys = { account: who.owner.userKey, item: itemKey };
  const before = await everything(api, who);

  // The item gets a key of its own, and its file's key goes under it.
  const current = await ok(api.call(who.owner, "GET", `/api/ciphers/${login.id}`));
  const edit = (big: boolean) => ({
    type: 1,
    organizationId: null,
    encryptedFor: who.owner.userId,
    key: encrypt(who.owner.userKey, itemKey),
    name: encrypt(itemKey, "Bank"),
    notes: null,
    favorite: false,
    reprompt: 0,
    lastKnownRevisionDate: current.revisionDate,
    fields: big ? [{ type: 0, name: encrypt(itemKey, "big"), value: encrypt(itemKey, "x".repeat(530 * 1024)) }] : [],
    login: { username: encrypt(itemKey, "mia"), password: encrypt(itemKey, "secret"), totp: null, uris: [] },
    attachments2: { [login.fileId]: { fileName: encrypt(itemKey, "statement.pdf"), key: encrypt(itemKey, login.fileKey) } },
  });
  const refused = await api.call(who.owner, "PUT", `/api/ciphers/${login.id}`, edit(true));
  const kept = await ok(api.call(who.owner, "GET", `/api/ciphers/${login.id}`));
  expect({
    answer: [refused.status, refused.body.message],
    itemKey: kept.key,
    file: await fileOpens(api, request, who, login.id, keys),
  }).toEqual({ answer: [400, TOO_LARGE], itemKey: null, file: opened });
  expect(await everything(api, who)).toEqual(before);

  await ok(api.call(who.owner, "PUT", `/api/ciphers/${login.id}`, edit(false)));
  const item = await ok(api.call(who.owner, "GET", `/api/ciphers/${login.id}`));
  expect(opener(item.key, keys)).toBe("account");
  expect(await fileOpens(api, request, who, login.id, keys)).toEqual({ ...opened, by: "item" });
});

test("a refused new item through /ciphers/create leaves nothing, and a good one is in its shared folder", async ({
  request,
}) => {
  const api = new Api(request);
  const who = await owner(request, "create");
  const before = await everything(api, who);
  const key = who.org.key;
  const cipher = (big: boolean) => ({
    type: 1,
    organizationId: who.org.id,
    encryptedFor: who.owner.userId,
    name: encrypt(key, "Shared login"),
    notes: null,
    favorite: false,
    reprompt: 0,
    fields: big ? [{ type: 0, name: encrypt(key, "big"), value: encrypt(key, "x".repeat(530 * 1024)) }] : [],
    login: { username: encrypt(key, "team"), password: encrypt(key, "secret"), totp: null, uris: [] },
  });

  const refused = await api.call(who.owner, "POST", "/api/ciphers/create", {
    cipher: cipher(true),
    collectionIds: [who.team],
  });
  const after = await everything(api, who);
  expect({
    answer: [refused.status, refused.body.message],
    items: after.vault.ciphers.length,
    revisionDateMoved: after.revision !== before.revision,
  }).toEqual({ answer: [400, TOO_LARGE], items: before.vault.ciphers.length, revisionDateMoved: false });
  expect(after).toEqual(before);

  const made = await ok(api.call(who.owner, "POST", "/api/ciphers/create", { cipher: cipher(false), collectionIds: [who.team] }));
  const item = await ok(api.call(who.owner, "GET", `/api/ciphers/${made.id}`));
  expect([item.organizationId, item.collectionIds, decrypt(key, item.name).toString()]).toEqual([
    who.org.id,
    [who.team],
    "Shared login",
  ]);
});
