// Checks docs/vectors/local-vault-v1.json (a vault with no account and no
// server, DESIGN.md, "On this device only") with a reader of its own, which
// makes the checks DESIGN.md lists, in its order: every file opens to what
// the vectors say, every value in it opens, and every file that must be
// refused is, for its reason. With a checkout of the clients repo, all of it
// runs again with upstream's own crypto (the SDK's public PureCrypto API)
// deriving the master key, opening the user key, and opening every value,
// body, and attachment:
//
//   node docs/vectors/check-local-vault-vectors.mjs docs/vectors/local-vault-v1.json
//   node meta/docs/vectors/check-local-vault-vectors.mjs meta/docs/vectors/local-vault-v1.json .
import { argon2Sync, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const [vectorsPath, clientsRoot] = process.argv.slice(2);
const v = JSON.parse(fs.readFileSync(vectorsPath, "utf8"));
const from64 = (text) => Buffer.from(text, "base64");
const b64 = (buffer) => Buffer.from(buffer).toString("base64");
const utf8 = (text) => Buffer.from(text, "utf8");
const sha256 = (data) => createHash("sha256").update(data).digest();
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();

let failures = 0;
let checks = 0;
let using = "";
const check = (ok, what) => {
  checks++;
  if (!ok) {
    failures++;
  }
  if (!ok || process.env.VERBOSE) {
    console.log(`${ok ? "ok  " : "FAIL"} ${using}: ${what}`);
  }
};

/** HKDF-Expand with SHA-256 (RFC 5869, 2.3), up to 64 bytes. */
const expand = (prk, info, length) => {
  const first = hmac(prk, Buffer.concat([utf8(info), Buffer.from([1])]));
  const second = hmac(prk, Buffer.concat([first, utf8(info), Buffer.from([2])]));
  return Buffer.concat([first, second]).subarray(0, length);
};

/** A master password's bytes: what was typed in NFC, as UTF-8, and nothing else changed. */
const passwordBytes = (typed) => utf8(typed.normalize("NFC"));

// The same three things, twice: with Node's crypto, and with upstream's.
const openWithNode = (key, iv, mac, data) => {
  if (!hmac(key.subarray(32), Buffer.concat([iv, data])).equals(mac)) {
    throw new Error("the MAC doesn't match");
  }
  const decipher = createDecipheriv("aes-256-cbc", key.subarray(0, 32), iv);
  return Buffer.concat([decipher.update(data), decipher.final()]);
};
const node = {
  name: "Node's crypto",
  masterKey: (password, salt, h) =>
    argon2Sync("argon2id", {
      message: password,
      nonce: sha256(salt),
      memory: h.kdfMemory * 1024,
      passes: h.kdfIterations,
      parallelism: h.kdfParallelism,
      tagLength: 32,
    }),
  openBytes: (text, key) => {
    const match = /^2\.([^|]+)\|([^|]+)\|([^|]+)$/.exec(text);
    if (!match) {
      throw new Error("not a type 2 string");
    }
    const [iv, data, mac] = match.slice(1).map(from64);
    return openWithNode(key, iv, mac, data);
  },
  openFile: (file, key) => {
    if (file[0] !== 2 || file.length < 65) {
      throw new Error("not an encrypted file");
    }
    return openWithNode(key, file.subarray(1, 17), file.subarray(17, 49), file.subarray(49));
  },
};
node.openKey = node.openBytes;
node.openText = (text, key) => node.openBytes(text, key).toString("utf8");

const upstream = () => {
  // createRequire wants an absolute path.
  const require = createRequire(path.resolve(clientsRoot, "package.json"));
  const { PureCrypto } = require("@bitwarden/sdk-internal");
  const u8 = (buffer) => new Uint8Array(buffer);
  return {
    name: "upstream's crypto",
    // Upstream takes Argon2id's salt as its SHA-256 itself.
    masterKey: (password, salt, h) =>
      Buffer.from(
        PureCrypto.derive_kdf_material(u8(password), u8(salt), {
          argon2id: { iterations: h.kdfIterations, memory: h.kdfMemory, parallelism: h.kdfParallelism },
        }),
      ),
    openKey: (text, key) => Buffer.from(PureCrypto.unwrap_symmetric_key(text, u8(key))),
    openBytes: (text, key) => Buffer.from(PureCrypto.symmetric_decrypt_bytes(text, u8(key))),
    openText: (text, key) => PureCrypto.symmetric_decrypt_string(text, u8(key)),
    openFile: (file, key) => Buffer.from(PureCrypto.symmetric_decrypt_filedata(u8(file), u8(key))),
  };
};

const { limits, headerKeyInfo, bodyKeyInfo } = v.format;
const FIELDS = [
  "vaultId",
  "saved",
  "kdf",
  "kdfIterations",
  "kdfMemory",
  "kdfParallelism",
  "salt",
  "key",
  "bodyLength",
  "bodySha256",
  "filesLength",
];
const NUMBERS = Object.keys(v.format.headerNumbers).filter((name) => name !== "about");
class Refused extends Error {}
const refuse = (because) => {
  throw new Refused(because);
};
const within = (n, [least, most]) => n >= least && n <= most;
/** Whether a number is written the one way it may be: digits only, no leading zero, at most 2^53 - 1. */
const isPlain = (text) => /^(0|[1-9][0-9]*)$/.test(text) && BigInt(text) <= BigInt(limits.number);
// A name and its value as written, in a JSON object with nothing nested.
const STRING = String.raw`"(?:[^"\\]|\\.)*"`;
const PAIR = new RegExp(String.raw`(${STRING})\s*:\s*(${STRING}|[^\s,}]+)`, "g");
const isBase64 = (text, length) =>
  typeof text === "string" && from64(text).length === length && b64(from64(text)) === text;

/** The header's text, checked: its fields, then each one's value. */
function readHeader(text) {
  let h;
  try {
    h = JSON.parse(text);
  } catch {
    refuse("damaged");
  }
  if (h == null || typeof h !== "object" || Array.isArray(h)) {
    refuse("damaged");
  }
  // As written: once read, 4.0, 4e0, and 4 are the same number, and a field
  // given twice is there once.
  const written = [...text.matchAll(PAIR)].map(([, name, value]) => [JSON.parse(name), value]);
  const names = written.map(([name]) => name);
  if (Object.keys(h).some((name) => !FIELDS.includes(name))) {
    refuse("newerApp");
  }
  if (new Set(names).size !== names.length || FIELDS.some((name) => !(name in h))) {
    refuse("damaged");
  }
  if (written.some(([name, value]) => NUMBERS.includes(name) && !isPlain(value))) {
    refuse("damaged");
  }
  for (const name of ["kdf", "kdfIterations", "kdfMemory", "kdfParallelism"]) {
    if (!within(h[name], v.format.headerNumbers[name])) {
      refuse("weakKdf");
    }
  }
  if (h.bodyLength > limits.bodyBytes || h.filesLength > limits.filesBytes) {
    refuse("tooLarge");
  }
  const wrapped = typeof h.key === "string" ? /^2\.([^|]+)\|([^|]+)\|([^|]+)$/.exec(h.key) : null;
  if (
    !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(h.vaultId) ||
    !within(h.saved, v.format.headerNumbers.saved) ||
    !isBase64(h.salt, 16) ||
    !isBase64(h.bodySha256, 32) ||
    !wrapped ||
    !isBase64(wrapped[1], 16) ||
    // A 64-byte key, padded to the next block.
    !isBase64(wrapped[2], 80) ||
    !isBase64(wrapped[3], 32) ||
    // The byte 2, an IV, a MAC, and one block or more.
    h.bodyLength < 65 ||
    (h.bodyLength - 49) % 16 !== 0
  ) {
    refuse("damaged");
  }
  return h;
}

/** Opens a vault's file, checking what DESIGN.md says in its order. */
function open(crypto, file, { password, bytes, userKey: given }) {
  const signature = from64(v.format.signature);
  if (!file.subarray(0, 8).equals(signature)) {
    refuse("notAVault");
  }
  if (file.length < 16) {
    refuse("notWhole");
  }
  const version = file.readUInt32BE(8);
  if (version === 0) {
    refuse("notAVault");
  }
  if (version !== v.format.version) {
    refuse("newerApp");
  }
  const headerLength = file.readUInt32BE(12);
  if (headerLength === 0) {
    refuse("damaged");
  }
  if (headerLength > limits.headerBytes) {
    refuse("tooLarge");
  }
  const head = 16 + headerLength;
  if (file.length < head + 64) {
    refuse("notWhole");
  }
  const signed = file.subarray(0, head);
  if (!sha256(signed).equals(file.subarray(head, head + 32))) {
    refuse("damaged");
  }
  const h = readHeader(file.subarray(16, head).toString("utf8"));
  const bodyEnd = head + 64 + h.bodyLength;
  if (file.length < bodyEnd) {
    refuse("notWhole");
  }
  if (file.length > bodyEnd + h.filesLength) {
    refuse("damaged");
  }
  const body = file.subarray(head + 64, bodyEnd);
  if (!sha256(body).equals(from64(h.bodySha256))) {
    refuse("damaged");
  }
  let userKey = given;
  if (!userKey) {
    const masterKey = crypto.masterKey(bytes ?? passwordBytes(password), from64(h.salt), h);
    const stretched = Buffer.concat([expand(masterKey, "enc", 32), expand(masterKey, "mac", 32)]);
    try {
      userKey = crypto.openKey(h.key, stretched);
    } catch {
      refuse("wrongPassword");
    }
  }
  const mac = file.subarray(head + 32, head + 64);
  if (userKey.length !== 64 || !hmac(expand(userKey, headerKeyInfo, 32), signed).equals(mac)) {
    refuse("changed");
  }
  let text;
  try {
    text = crypto.openFile(body, expand(userKey, bodyKeyInfo, 64)).toString("utf8");
  } catch {
    refuse("damaged");
  }
  return { header: h, userKey, text, body: JSON.parse(text), after: file.subarray(bodyEnd) };
}
const reasonFor = (crypto, file, how) => {
  try {
    open(crypto, file, how);
    return "opened";
  } catch (e) {
    if (e instanceof Refused) {
      return e.message;
    }
    throw e;
  }
};

/** Every encrypted string in `value`, by where it is, but not attachments' keys. */
function strings(value, where = "", found = {}) {
  if (typeof value === "string") {
    if (value.startsWith("2.") && !/^attachments\.\d+\.key$/.test(where)) {
      found[where] = value;
    }
  } else if (value && typeof value === "object") {
    for (const [name, inner] of Object.entries(value)) {
      strings(inner, where ? `${where}.${name}` : name, found);
    }
  }
  return found;
}
/** Each of `value`'s strings opens to what `opens` says, with nothing more in either. */
function opensTo(crypto, value, key, opens, what) {
  const found = strings(value);
  const names = (o) => Object.keys(o).sort().join();
  check(names(found) === names(opens ?? {}), `${what}: the same values as the vectors list`);
  for (const [where, text] of Object.entries(found)) {
    let plain = null;
    try {
      plain = crypto.openText(text, key);
    } catch {
      // Said by the check.
    }
    check(plain !== null && plain === opens?.[where], `${what}: ${where}`);
  }
}
function bodyOpensTo(crypto, opened, opens, what) {
  const { body, userKey } = opened;
  opensTo(crypto, { name: body.name }, userKey, opens.vault, `${what}, the vault`);
  for (const entry of [...body.folders, ...body.ciphers]) {
    opensTo(crypto, entry, userKey, opens[entry.id], `${what}, ${entry.id}`);
  }
  check(
    Object.keys(opens).length === 1 + body.folders.length + body.ciphers.length,
    `${what}: every item and folder the vectors list`,
  );
  // Nothing a person typed is in the file as they typed it.
  for (const values of Object.values(opens)) {
    for (const plain of Object.values(values)) {
      check(plain.length < 8 || !opened.text.includes(plain), `${what}: "${plain.slice(0, 20)}" isn't in the body in the clear`);
    }
  }
}
/** A vault's keys, and the file they make, are the vectors'. */
function keysAre(crypto, keys, made, what) {
  const salt = from64(keys.salt);
  check(sha256(salt).equals(from64(keys.argon2Salt)), `${what}: Argon2id's salt is the salt's SHA-256`);
  check(b64(passwordBytes(keys.password)) === keys.passwordBytes, `${what}: the password's bytes`);
  const masterKey = crypto.masterKey(passwordBytes(keys.password), salt, keys);
  check(b64(masterKey) === keys.masterKey, `${what}: the master key`);
  const stretched = Buffer.concat([expand(masterKey, "enc", 32), expand(masterKey, "mac", 32)]);
  check(b64(stretched) === keys.stretchedKey, `${what}: the stretched key`);
  const userKey = crypto.openKey(keys.key, stretched);
  check(b64(userKey) === keys.userKey, `${what}: the user key`);
  check(b64(expand(userKey, headerKeyInfo, 32)) === keys.headerKey, `${what}: the header key`);
  check(b64(expand(userKey, bodyKeyInfo, 64)) === keys.bodyKey, `${what}: the body key`);

  const file = from64(made.file);
  const head = 16 + Buffer.byteLength(made.header);
  check(file.subarray(16, head).toString("utf8") === made.header, `${what}: the header's text`);
  check(b64(file.subarray(head, head + 32)) === made.checksum, `${what}: the checksum`);
  check(b64(file.subarray(head + 32, head + 64)) === made.headerMac, `${what}: the header's MAC`);
  check(b64(file.subarray(head + 65, head + 81)) === made.bodyIv, `${what}: the body's IV`);
  const opened = open(crypto, file, { password: keys.password });
  check(opened.text === made.bodyText, `${what}: the body`);
  check(opened.header.saved === made.saved, `${what}: the count of saves`);
  check(opened.header.key === keys.key, `${what}: the header has the wrapped key`);
  const withKey = open(crypto, file, { userKey });
  check(withKey.text === made.bodyText, `${what}: the body, with the user key itself`);
  return opened;
}

/** What's answered when someone sets a master password, from what they typed, before its strength. */
function setting(typed) {
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(typed);
  } catch {
    return { answer: "notText" };
  }
  if (/[\0\ufffd]/.test(text)) {
    return { answer: "notText" };
  }
  if (/\p{Cn}/u.test(text)) {
    return { answer: "unassigned" };
  }
  const counted = [...text.normalize("NFC")].length;
  return { answer: counted < v.password.setting.fewest ? "tooShort" : "ok", counted };
}

/** The file of one of `refused.headers`: its header under a right checksum and MAC, over save 4's body. */
function fileWithHeader(text) {
  const whole = from64(v.saves.save4.file);
  const body = whole.subarray(16 + Buffer.byteLength(v.saves.save4.header) + 64);
  const head = Buffer.alloc(16);
  from64(v.format.signature).copy(head);
  head.writeUInt32BE(v.format.version, 8);
  head.writeUInt32BE(Buffer.byteLength(text), 12);
  const signed = Buffer.concat([head, utf8(text)]);
  return Buffer.concat([signed, sha256(signed), hmac(from64(v.saves.headerKey), signed), body]);
}

function everything(crypto) {
  using = crypto.name;

  // The vault with everything in it, and its attachments.
  const vault = keysAre(crypto, v.vault, v.vault, "vault");
  bodyOpensTo(crypto, vault, v.vault.opens, "vault");
  const kinds = vault.body.ciphers.map((c) => c.type);
  check([1, 2, 3, 4, 5, 6, 7, 8].every((kind) => kinds.includes(kind)), "vault: an item of each kind");
  check(
    [0, 1, 2, 3].every((type) => vault.body.ciphers.some((c) => c.fields.some((f) => f.type === type))),
    "vault: each kind of field",
  );
  check(
    vault.body.ciphers.every((c) => c.organizationId === null && c.key === null && c.collectionIds.length === 0),
    "vault: no item is an organization's, or has a key of its own",
  );
  const listed = vault.body.ciphers.flatMap((c) => c.attachments ?? []);
  check(
    JSON.stringify(vault.body.files) ===
      JSON.stringify(v.vault.attachments.map((a) => ({ id: a.id, length: from64(a.encrypted).length }))),
    "vault: the body lists each attachment's file and its length",
  );
  check(
    vault.body.files.every(({ length }) => length >= 65 && length % 16 === 1) &&
      vault.body.files.reduce((sum, { length }) => sum + length, 0) === vault.header.filesLength,
    "vault: the attachments' lengths add up to the header's",
  );
  const readFiles = (after) => {
    let at = 0;
    return vault.body.files.map(({ id, length }) => {
      const file = at + length <= after.length ? after.subarray(at, at + length) : null;
      at += length;
      return { id, file };
    });
  };
  const backup = open(crypto, from64(v.vault.backup), { password: v.vault.password });
  check(backup.text === vault.text, "backup: the same body");
  check(backup.after.length === backup.header.filesLength, "backup: every attachment is in it");
  for (const [i, { id, file }] of readFiles(backup.after).entries()) {
    const wanted = v.vault.attachments[i];
    const entry = listed.find((a) => a.id === id);
    const key = crypto.openKey(entry.key, vault.userKey);
    check(b64(key) === wanted.key, `attachment ${id}: its key`);
    check(file != null && b64(file) === wanted.encrypted, `attachment ${id}: its file, from the backup`);
    check(b64(crypto.openFile(file, key)) === wanted.plain, `attachment ${id}: what it opens to`);
  }
  const cut = open(crypto, from64(v.vault.backup).subarray(0, v.refused.backupCutAt), {
    password: v.vault.password,
  });
  const left = readFiles(cut.after);
  check(
    cut.text === vault.text && left[0].file != null && left[left.length - 1].file == null,
    "a backup cut off in its last attachment: the items and the first attachment are there",
  );
  const { id: swappedId, encrypted: swapped } = v.refused.swappedAttachments;
  let openedSwapped = true;
  try {
    crypto.openFile(from64(swapped), from64(v.vault.attachments.find((a) => a.id === swappedId).key));
  } catch {
    openedSwapped = false;
  }
  check(!openedSwapped, "one attachment's file in place of another's is refused");

  // The passkey's key is the one its public key says, as upstream reads it.
  const passkey = Object.values(v.vault.opens).find((o) => o["login.fido2Credentials.0.keyValue"]);
  const jwk = createPublicKey(
    createPrivateKey({
      key: Buffer.from(passkey["login.fido2Credentials.0.keyValue"], "base64url"),
      format: "der",
      type: "pkcs8",
    }),
  ).export({ format: "jwk" });
  check(
    b64(Buffer.from(jwk.x, "base64url")) === v.vault.passkeyPublic.x &&
      b64(Buffer.from(jwk.y, "base64url")) === v.vault.passkeyPublic.y,
    "the passkey's key is its public key's",
  );

  // Two saves, and a new master password.
  const save3 = keysAre(crypto, v.saves, v.saves.save3, "save 3");
  const save4 = keysAre(crypto, v.saves, v.saves.save4, "save 4");
  bodyOpensTo(crypto, save3, v.saves.save3.opens, "save 3");
  bodyOpensTo(crypto, save4, v.saves.save4.opens, "save 4");
  const reused = Object.values(strings(save3.body)).filter((s) => Object.values(strings(save4.body)).includes(s));
  check(reused.length === 0, "save 4 encrypts each value it writes again with a new IV");
  const save5 = keysAre(crypto, v.newPassword, v.newPassword.save5, "new password");
  bodyOpensTo(crypto, save5, v.newPassword.save5.opens, "new password");
  check(
    JSON.stringify(v.newPassword.save5.opens) === JSON.stringify(v.saves.save4.opens),
    "new password: every value is what it was",
  );
  for (const what of ["salt", "masterKey", "userKey", "key", "headerKey", "bodyKey"]) {
    check(v.newPassword[what] !== v.saves[what], `new password: another ${what}`);
  }
  check(v.newPassword.vaultId === v.saves.vaultId, "new password: the same vault id");
  check(
    reasonFor(crypto, from64(v.newPassword.save5.file), { userKey: from64(v.saves.userKey) }) === "changed",
    "new password: the old user key is refused",
  );
  for (const text of Object.values(strings(save5.body))) {
    let opened = true;
    try {
      crypto.openBytes(text, save4.userKey);
    } catch {
      opened = false;
    }
    check(!opened, "new password: the old user key opens none of its values");
  }

  // A master password typed in different ways that look the same.
  const n = v.password;
  const typedVault = keysAre(crypto, n, n.save1, "a password in NFC");
  bodyOpensTo(crypto, typedVault, n.save1.opens, "a password in NFC");
  const nfcFile = from64(n.save1.file);
  for (const form of n.typed) {
    const typed = from64(form.utf8);
    const text = typed.toString("utf8");
    check(
      [...text].map((c) => c.codePointAt(0).toString(16).padStart(4, "0")).join(" ") === form.codePoints,
      `password, ${form.name}: its code points`,
    );
    check(b64(passwordBytes(text)) === n.passwordBytes, `password, ${form.name}: the same bytes in NFC`);
    check(reasonFor(crypto, nfcFile, { password: text }) === "opened", `password, ${form.name}: opens the vault`);
    const asTyped = b64(crypto.masterKey(typed, from64(n.salt), n));
    check(asTyped === form.masterKeyWithoutNfc, `password, ${form.name}: its master key without NFC`);
    check((asTyped === n.masterKey) === form.sameWithoutNfc, `password, ${form.name}: whether that's the same key`);
    check(
      reasonFor(crypto, nfcFile, { bytes: typed }) === (form.sameWithoutNfc ? "opened" : "wrongPassword"),
      `password, ${form.name}: without NFC, it ${form.sameWithoutNfc ? "opens" : "doesn't open"} the vault`,
    );
  }
  check(
    n.typed.some((form) => form.sameWithoutNfc) && n.typed.some((form) => !form.sameWithoutNfc),
    "password: a form that's NFC already, and one that isn't",
  );
  check(
    new Set(n.typed.map((form) => form.utf8)).size === n.typed.length,
    "password: each form is other bytes",
  );
  for (const other of n.others) {
    const text = from64(other.utf8).toString("utf8");
    check(reasonFor(crypto, nfcFile, { password: text }) === "wrongPassword", `password, ${other.name}: refused`);
  }
  for (const c of n.setting.cases) {
    const { answer, counted } = setting(from64(c.utf8));
    check(
      answer === c.answer && counted === c.counted,
      `setting a password, ${c.about} (it was: ${answer}, ${counted})`,
    );
  }
  // Only a Node with Unicode 17.0 or later can say this one.
  if (Number.parseFloat(process.versions.unicode) >= 17) {
    check(
      b64(passwordBytes(from64(n.unicode17.utf8).toString("utf8"))) === n.unicode17.nfcUtf8,
      "a mark from Unicode 17.0 is put in order",
    );
    check(n.unicode17.nfcUtf8 !== n.unicode17.unicode15Utf8, "and Unicode 15's NFC is other bytes");
  } else {
    console.log(`not checked: a mark from Unicode 17.0 (this Node has Unicode ${process.versions.unicode})`);
  }

  // Each number in the header as large as it may be.
  const most = v.largestNumbers;
  check(from64(most.file).equals(fileWithHeader(most.header)), "the largest numbers: the file");
  const largest = open(crypto, from64(most.file), { userKey: from64(v.saves.userKey) });
  check(
    ["saved", "kdf", "kdfIterations", "kdfMemory", "kdfParallelism", "filesLength"].every(
      (name) => largest.header[name] === most[name] && most[name] === v.format.headerNumbers[name][1],
    ) && most.header.includes('"saved":9007199254740991,'),
    "the largest numbers: read as exactly what they are",
  );

  // A later version's file that this one opens.
  const later = open(crypto, from64(v.laterVersion.file), { password: v.saves.password });
  check(later.text === v.laterVersion.bodyText, "a later version's: the body");
  bodyOpensTo(crypto, later, v.laterVersion.opens, "a later version's");
  const attachment = later.body.ciphers.find((c) => c.id === v.laterVersion.edited).attachments[0];
  check(
    attachment.id === v.laterVersion.badAttachmentId && !/^[0-9a-f]{32}$/.test(attachment.id),
    "a later version's: the attachment's id isn't one",
  );
  check(
    later.body.ciphers.some((c) => c.id === v.laterVersion.unknownKind && c.type === 99),
    "a later version's: an item of a kind this one doesn't know",
  );

  // The PIN. Upstream has no Argon2id that takes the salt as it is.
  const p = v.pin;
  const pinKey = argon2Sync("argon2id", {
    message: utf8(p.pin),
    nonce: from64(p.salt),
    memory: p.memoryMib * 1024,
    passes: p.iterations,
    parallelism: p.parallelism,
    tagLength: 32,
  });
  check(b64(pinKey) === p.pinKey, "PIN: its key");
  const info = [p.label, p.server, p.userId, p.account].join("\0");
  check(p.server === "local" && b64(utf8(info)) === p.info, "PIN: the info");
  check(b64(expand(pinKey, info, 64)) === p.wrappingKey, "PIN: the wrapping key");
  check(b64(crypto.openKey(p.wrapped, from64(p.wrappingKey))) === v.saves.userKey, "PIN: opens the user key");
  check(JSON.parse(p.record).wrapped === p.wrapped, "PIN: the record");
  check(b64(sha256(utf8(v.saves.key))) === p.madeFor, "PIN: what it was made for");
  const asAccount = [p.label, p.asAnAccounts.server, p.userId, p.account].join("\0");
  check(b64(expand(pinKey, asAccount, 64)) === p.asAnAccounts.wrappingKey, "PIN: an account's wrapping key");
  let openedAsAccount = true;
  try {
    crypto.openKey(p.wrapped, from64(p.asAnAccounts.wrappingKey));
  } catch {
    openedAsAccount = false;
  }
  check(!openedAsAccount, "PIN: an account's doesn't open the vault's");

  // Moving into an account.
  const m = v.move;
  const accountKey = from64(m.accountUserKey);
  opensTo(crypto, m.item, accountKey, m.opens, "moved");
  const original = v.vault.opens[m.from];
  const local = Object.entries(original).filter(([where]) => !where.startsWith("attachments."));
  check(
    local.every(([where, plain]) => m.opens[where] === plain),
    "moved: every value is what it was in the vault",
  );
  const added = Object.keys(m.opens).filter((where) => !(where in original));
  check(
    added.length === 2 &&
      added.some((w) => m.opens[w] === "keykeeper.moved") &&
      added.some((w) => m.opens[w] === `${v.vault.vaultId}/${m.from}`) &&
      m.marker === `${v.vault.vaultId}/${m.from}`,
    "moved: only the mark that says where it came from is added",
  );
  // What isn't encrypted is as it was: the dates, how each website matches,
  // what a linked field is linked to. Left out: what's the server's to say,
  // the attachments (sent after), and the mark.
  const unencrypted = (item, fields) => {
    const kept = Object.fromEntries(
      ["type", "favorite", "reprompt", "archivedDate", "login", "passwordHistory"].map((name) => [name, item[name]]),
    );
    return JSON.stringify({ ...kept, fields }, (_, value) =>
      typeof value === "string" && value.startsWith("2.") ? "encrypted" : value,
    );
  };
  const inTheVault = vault.body.ciphers.find((c) => c.id === m.from);
  check(
    unencrypted(inTheVault, inTheVault.fields) === unencrypted(m.item, m.item.fields.slice(0, -1)) &&
      m.item.login.passwordRevisionDate !== null,
    "moved: everything that isn't encrypted is as it was",
  );
  const sent = JSON.stringify(m.item);
  const inVault = Object.values(strings(inTheVault));
  check(!inVault.some((text) => sent.includes(text)), "moved: no string is one from the vault");
  check(
    ![v.vault.userKey, v.vault.key, v.vault.headerKey, v.vault.bodyKey].some((key) => sent.includes(key)),
    "moved: none of the vault's keys are in it",
  );
  for (const text of Object.values(strings(m.item))) {
    let opened = true;
    try {
      crypto.openBytes(text, vault.userKey);
    } catch {
      opened = false;
    }
    check(!opened, "moved: the vault's user key opens none of it");
  }

  // Everything that must be refused.
  for (const c of v.refused.cases) {
    const file = from64(c.file);
    const reason = reasonFor(crypto, file, { password: c.password ?? v.saves.password });
    check(reason === c.because, `${c.name}: refused as ${c.because} (it was: ${reason})`);
    if (c.alsoWithUserKey) {
      const withKey = reasonFor(crypto, file, { userKey: from64(v.saves.userKey) });
      check(withKey === c.alsoWithUserKey, `${c.name}: with the user key, ${c.alsoWithUserKey} (it was: ${withKey})`);
    }
  }
  for (const c of v.refused.headers) {
    const written = new RegExp(`"${c.field}":([^,}]+)`).exec(c.header)?.[1];
    check(written === c.number, `${c.field} as ${c.number}: in the header as written`);
    const changed = fileWithHeader(c.header);
    const reason = reasonFor(crypto, changed, { password: v.saves.password });
    check(reason === c.because, `${c.field} as ${c.number}: refused as ${c.because} (it was: ${reason})`);
    const withKey = reasonFor(crypto, changed, { userKey: from64(v.saves.userKey) });
    check(withKey === c.because, `${c.field} as ${c.number}: with the user key too (it was: ${withKey})`);
  }
  check(
    NUMBERS.every((name) => v.refused.headers.some((c) => c.field === name)),
    "every number in the header has cases",
  );
  check(
    b64(fileWithHeader(v.saves.save4.header)) === v.saves.save4.file,
    "the header cases' file, with save 4's own header, is save 4",
  );
  const file = from64(v.saves.save4.file);
  for (const at of v.refused.cutAt) {
    const reason = reasonFor(crypto, file.subarray(0, at), { password: v.saves.password });
    check(reason === (at < 8 ? "notAVault" : "notWhole"), `cut to ${at} bytes (it was: ${reason})`);
  }
}

everything(node);
if (clientsRoot) {
  everything(upstream());
}

// Beyond the cases: with the user key (so nothing is derived), each byte of
// a whole file changed, and each length short of it, is refused. The
// checksum is also put right after each change to the header, as someone
// with no key could.
using = "every byte";
const userKey = from64(v.saves.userKey);
const file = from64(v.saves.save4.file);
const head = 16 + Buffer.byteLength(v.saves.save4.header);
let opened = 0;
for (let at = 0; at < file.length; at++) {
  const changed = Buffer.from(file);
  changed[at] ^= 1;
  opened += reasonFor(node, changed, { userKey }) === "opened" ? 1 : 0;
  if (at < head) {
    sha256(changed.subarray(0, head)).copy(changed, head);
    opened += reasonFor(node, changed, { userKey }) === "opened" ? 1 : 0;
  }
  opened += reasonFor(node, file.subarray(0, at), { userKey }) === "opened" ? 1 : 0;
}
check(opened === 0, `each of ${file.length} bytes changed, and each shorter length, is refused (${opened} opened)`);

console.log(
  `${checks - failures} of ${checks} checks passed (${clientsRoot ? "Node's crypto and upstream's" : "Node's crypto only"})`,
);
if (failures > 0) {
  process.exit(1);
}
