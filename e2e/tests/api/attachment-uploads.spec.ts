// An item's files are never lost or left half made (DESIGN.md, "An item's
// files: never lost or left half made"). Real keys and real files, on a
// server of their own whose storage limit for files is 64 KB, and whose
// storage the tests make fail by putting a plain file where an item's folder
// of files goes. After each refusal, the file the item had still opens with
// the key it had, and nothing the person syncs lists a file that doesn't.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { type APIRequestContext, expect, request as apiRequest, test } from "@playwright/test";

import { attachmentUploadsServerPort } from "../../paths.mjs";
import {
  decrypt,
  encrypt,
  type RealAccount,
  realAccount,
  realOrganization,
  type RealOrganization,
  realPersonalLogin,
  type SymmetricKey,
} from "../support/vault-crypto";

import { Api } from "./support";

const e2eDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CONTENTS = "The statement's contents, encrypted with the file's own key.";
const NO_ROOM = "Attachment storage limit exceeded with this file";
// More than the server's 64 KB for a person's files.
const TOO_BIG = 70 * 1024;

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

/** A file as the apps make one: its own key and name under `key`, and its contents under its own key. */
function newFile(key: SymmetricKey, name: string, padding = 0) {
  const fileKey = randomBytes(64);
  const contents = Buffer.from(encrypt(fileKey, CONTENTS + " ".repeat(padding)));
  return { key: encrypt(key, fileKey), name: encrypt(key, name), contents };
}

test.describe("an item's files", () => {
  let server: ChildProcess;
  let dataDir: string;
  let http: APIRequestContext;
  let api: Api;

  test.beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "keykeeper-e2e-attachment-uploads-"));
    server = spawn(process.execPath, ["server.mjs"], {
      cwd: e2eDir,
      env: {
        ...process.env,
        KK_PORT: attachmentUploadsServerPort,
        KK_DATA_DIR: dataDir,
        KK_ATTACHMENT_LIMIT: "64",
      },
      stdio: "ignore",
    });
    http = await apiRequest.newContext({
      baseURL: `https://127.0.0.1:${attachmentUploadsServerPort}`,
      ignoreHTTPSErrors: true,
    });
    await expect
      .poll(async () => (await http.get("/alive").catch(() => null))?.status() ?? 0, { timeout: 60_000 })
      .toBe(200);
    api = new Api(http);
  });

  test.afterAll(async () => {
    await http?.dispose();
    const exited = new Promise((resolve) => server.once("exit", resolve));
    server.kill("SIGTERM");
    await exited;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  /**
   * Runs `then` while storage can't write any file of the item: a plain
   * file where its folder of files goes, with the folder set aside, as a
   * folder the server can't write would be. Puts it back after.
   */
  async function storageFailsFor<T>(itemId: string, then: () => Promise<T>): Promise<T> {
    const folder = path.join(dataDir, "attachments", itemId);
    const aside = `${folder}.aside`;
    const had = fs.existsSync(folder);
    if (had) {
      fs.renameSync(folder, aside);
    }
    fs.mkdirSync(path.dirname(folder), { recursive: true });
    fs.writeFileSync(folder, "not a folder");
    try {
      return await then();
    } finally {
      fs.rmSync(folder);
      if (had) {
        fs.renameSync(aside, folder);
      }
    }
  }

  /** The files storage has for an item. */
  function filesOf(itemId: string): string[] {
    const folder = path.join(dataDir, "attachments", itemId);
    return fs.existsSync(folder) ? fs.readdirSync(folder).sort() : [];
  }

  /** A file in one request (legacy), as the apps upload one: its id, from the item the server answers. */
  async function uploadLegacy(who: RealAccount, itemId: string, file: ReturnType<typeof newFile>) {
    return http.fetch(`/api/ciphers/${itemId}/attachment`, {
      method: "POST",
      headers: { Authorization: `Bearer ${who.token}` },
      multipart: {
        key: file.key,
        data: { name: file.name, mimeType: "application/octet-stream", buffer: file.contents },
      },
    });
  }

  /** The old way to move a file into an organization: the file again, under the organization's key. */
  async function share(who: RealAccount, itemId: string, fileId: string, file: ReturnType<typeof newFile>) {
    return http.fetch(`/api/ciphers/${itemId}/attachment/${fileId}/share`, {
      method: "POST",
      headers: { Authorization: `Bearer ${who.token}` },
      multipart: {
        key: file.key,
        data: { name: file.name, mimeType: "application/octet-stream", buffer: file.contents },
      },
    });
  }

  /** Both requests of a v2 upload; `declared` is the size the first says. */
  async function uploadV2(who: RealAccount, itemId: string, file: ReturnType<typeof newFile>, declared?: number) {
    const row = await ok(
      api.call(who, "POST", `/api/ciphers/${itemId}/attachment/v2`, {
        key: file.key,
        fileName: file.name,
        fileSize: declared ?? file.contents.length,
      }),
    );
    const sent = await http.fetch(`/api/ciphers/${itemId}/attachment/${row.attachmentId}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${who.token}` },
      multipart: { data: { name: file.name, mimeType: "application/octet-stream", buffer: file.contents } },
    });
    return { id: row.attachmentId as string, status: sent.status(), body: await sent.json().catch(() => null) };
  }

  /** Each file the item lists, as the key that opens it, its name, and what's in it. */
  async function filesOpen(who: RealAccount, itemId: string, keys: Record<string, SymmetricKey>) {
    const item = await ok(api.call(who, "GET", `/api/ciphers/${itemId}`));
    const opened = [];
    for (const file of item.attachments ?? []) {
      const by = opener(file.key, keys);
      if (by === "nothing") {
        opened.push({ by, name: "can't be opened", contents: "can't be opened" });
        continue;
      }
      const link = await ok(api.call(who, "GET", `/api/ciphers/${itemId}/attachment/${file.id}`));
      const download = await http.get(link.url);
      opened.push({
        by,
        name: download.ok() ? decrypt(keys[by], file.fileName).toString() : "won't download",
        contents: download.ok()
          ? decrypt(decrypt(keys[by], file.key), (await download.body()).toString()).toString().trimEnd()
          : `won't download: ${download.status()}`,
      });
    }
    return opened;
  }

  /** Everything the person syncs, without the files' links, which change, and their revision date. */
  async function everything(who: RealAccount) {
    const vault = await ok(api.call(who, "GET", "/api/sync?excludeDomains=true"));
    for (const item of vault.ciphers) {
      for (const file of item.attachments ?? []) {
        delete file.url;
      }
    }
    return { vault, revision: await ok(api.call(who, "GET", "/api/accounts/revision-date")) };
  }

  type Owner = { owner: RealAccount; org: RealOrganization };

  async function owner(name: string): Promise<Owner> {
    const owner = await realAccount(http, `${name}-owner`);
    const org = await realOrganization(http, owner, `Files ${name}`);
    return { owner, org };
  }

  test("a share refused at storage or at the storage limit keeps the file, which still opens", async () => {
    const { owner: mia, org } = await owner("share");
    const itemId = await realPersonalLogin(http, mia, {
      name: "Bank",
      username: "mia",
      password: "secret",
      uri: "https://bank.example.test",
    });
    const uploaded = await uploadLegacy(mia, itemId, newFile(mia.userKey, "statement.pdf"));
    expect(uploaded.status(), await uploaded.text()).toBe(200);
    const fileId = (await uploaded.json()).attachments[0].id;
    const keys = { account: mia.userKey, organization: org.key };
    const opened = [{ by: "account", name: "statement.pdf", contents: CONTENTS }];
    expect(await filesOpen(mia, itemId, keys)).toEqual(opened);
    const before = await everything(mia);

    // Storage can't write the new file.
    const failed = await storageFailsFor(itemId, () => share(mia, itemId, fileId, newFile(org.key, "statement.pdf")));
    expect(failed.status()).toBe(400);
    expect(await filesOpen(mia, itemId, keys)).toEqual(opened);
    expect(await everything(mia)).toEqual(before);
    expect(filesOf(itemId)).toEqual([fileId]);

    // The new file is larger than the room left.
    const big = await share(mia, itemId, fileId, newFile(org.key, "statement.pdf", TOO_BIG));
    expect([big.status(), (await big.json()).message]).toEqual([400, NO_ROOM]);
    expect(await filesOpen(mia, itemId, keys)).toEqual(opened);
    expect(await everything(mia)).toEqual(before);
    expect(filesOf(itemId)).toEqual([fileId]);

    // Shared: the new file opens with the organization's key, and the old one is gone.
    const shared = await share(mia, itemId, fileId, newFile(org.key, "statement.pdf"));
    expect(shared.status(), await shared.text()).toBe(200);
    const newId = (await shared.json()).attachments[0].id;
    expect(await filesOpen(mia, itemId, keys)).toEqual([{ ...opened[0], by: "organization" }]);
    expect(filesOf(itemId)).toEqual([newId]);
  });

  test("a refused upload leaves no file that doesn't open, and the app's clean-up after it is answered", async () => {
    const { owner: mia } = await owner("upload");
    const itemId = await realPersonalLogin(http, mia, {
      name: "Contract",
      username: "mia",
      password: "secret",
      uri: "https://contract.example.test",
    });
    const keys = { account: mia.userKey };
    const before = await ok(api.call(mia, "GET", `/api/ciphers/${itemId}`));

    // Two requests (v2): storage can't write the file.
    const failed = await storageFailsFor(itemId, () => uploadV2(mia, itemId, newFile(mia.userKey, "contract.pdf")));
    expect(failed.status).toBe(400);
    expect(await filesOpen(mia, itemId, keys)).toEqual([]);
    // The web vault deletes the file's row after a failed upload: answered as done.
    await ok(api.call(mia, "DELETE", `/api/ciphers/${itemId}/attachment/${failed.id}`));

    // Larger than the room left, though the first request said less.
    const big = await uploadV2(mia, itemId, newFile(mia.userKey, "contract.pdf", TOO_BIG), 1024);
    expect([big.status, big.body?.message]).toEqual([400, NO_ROOM]);
    expect(await filesOpen(mia, itemId, keys)).toEqual([]);
    await ok(api.call(mia, "DELETE", `/api/ciphers/${itemId}/attachment/${big.id}`));

    // One request (legacy): storage can't write the file.
    const legacy = await storageFailsFor(itemId, () => uploadLegacy(mia, itemId, newFile(mia.userKey, "contract.pdf")));
    expect(legacy.status()).toBe(400);
    expect(await filesOpen(mia, itemId, keys)).toEqual([]);
    expect(filesOf(itemId)).toEqual([]);
    // The item is as it was: no file listed, in what it answers and in what syncs.
    expect(await ok(api.call(mia, "GET", `/api/ciphers/${itemId}`))).toEqual(before);
    const synced = (await everything(mia)).vault.ciphers.find((c: any) => c.id === itemId);
    expect(synced.attachments ?? []).toEqual([]);

    // A good upload opens; a second upload to it is refused, and it still opens.
    const file = newFile(mia.userKey, "contract.pdf");
    const good = await uploadV2(mia, itemId, file);
    expect(good.status, JSON.stringify(good.body)).toBe(200);
    const opened = [{ by: "account", name: "contract.pdf", contents: CONTENTS }];
    expect(await filesOpen(mia, itemId, keys)).toEqual(opened);
    const again = await http.fetch(`/api/ciphers/${itemId}/attachment/${good.id}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${mia.token}` },
      multipart: { data: { name: file.name, mimeType: "application/octet-stream", buffer: Buffer.from("garbage") } },
    });
    expect([again.status(), (await again.json()).message]).toEqual([400, "This file was uploaded already."]);
    expect(await filesOpen(mia, itemId, keys)).toEqual(opened);
    expect(filesOf(itemId)).toEqual([good.id]);
  });
});
