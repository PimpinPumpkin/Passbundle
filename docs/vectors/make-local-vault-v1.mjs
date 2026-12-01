// Makes docs/vectors/local-vault-v1.json:
//
//   node docs/vectors/make-local-vault-v1.mjs > docs/vectors/local-vault-v1.json
//
// A vault with no account and no server (DESIGN.md, "On this device only"):
// its keys, its file, the file after a new master password, its PIN, an
// item encrypted again for an account, and files that must be refused, with
// why. check-local-vault-vectors.mjs reads it all back with a reader of its
// own, and with upstream's crypto.
//
// Plain Node only (24.7 or later, for Argon2 in node:crypto), independently
// of the core (Rust), so the core is checked against it. Every input is
// fixed (bytes counted up from a start, a hash of a name for each IV), so
// this file comes out the same every time; the apps use random keys, salts,
// and IVs, and are tested by opening what's here, and by making each part
// exactly from the same inputs. The body's JSON is the one part the core
// need not write byte for byte: any order of its fields is the same body.
import { argon2Sync, createCipheriv, createHash, createHmac, createPrivateKey } from "node:crypto";

import { publicKey as p256Public } from "./rfc6979-p256.mjs";

const bytes = (start, length) => Buffer.from(Array.from({ length }, (_, i) => (start + i) & 0xff));
const b64 = (buffer) => Buffer.from(buffer).toString("base64");
const utf8 = (text) => Buffer.from(text, "utf8");
const sha256 = (...parts) => createHash("sha256").update(Buffer.concat(parts)).digest();
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();

// HKDF-Expand alone (RFC 5869, 2.3): Node's hkdf always extracts first.
const hkdfExpand = (prk, info, length) => {
  let t = Buffer.alloc(0);
  let out = Buffer.alloc(0);
  for (let i = 1; out.length < length; i++) {
    t = hmac(prk, Buffer.concat([t, utf8(info), Buffer.from([i])]));
    out = Buffer.concat([out, t]);
  }
  return out.subarray(0, length);
};

// A fixed IV for each thing encrypted, different for each name.
const ivNames = new Set();
const ivFor = (name) => {
  if (ivNames.has(name)) {
    throw new Error(`the IV named ${name} was used already`);
  }
  ivNames.add(name);
  return sha256(utf8(`local vault test IV: ${name}`)).subarray(0, 16);
};

// AES-256-CBC with PKCS#7, then HMAC-SHA256 over the IV and the ciphertext,
// as docs/core.md's format has it, under a 64-byte key: as a string (type
// 2), and as a file (the byte 2, the IV, the MAC, the ciphertext).
const seal = (key, iv, plain) => {
  const cipher = createCipheriv("aes-256-cbc", key.subarray(0, 32), iv);
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { iv, data, mac: hmac(key.subarray(32), Buffer.concat([iv, data])) };
};
const type2 = (key, iv, plain) => {
  const { data, mac } = seal(key, iv, plain);
  return `2.${b64(iv)}|${b64(data)}|${b64(mac)}`;
};
const type2File = (key, iv, plain) => {
  const { data, mac } = seal(key, iv, plain);
  return Buffer.concat([Buffer.from([2]), iv, mac, data]);
};

// The largest whole number every reader has exactly: 2^53 - 1.
const MOST = Number.MAX_SAFE_INTEGER;
const limits = {
  number: MOST,
  headerBytes: 4096,
  bodyBytes: 64 * 1024 * 1024,
  filesBytes: 2 * 1024 * 1024 * 1024,
  items: 50_000,
  itemBytes: 512 * 1024,
};
const kdfFloor = { kdf: 1, kdfIterations: 3, kdfMemory: 64, kdfParallelism: 4 };
const kdfWritten = { kdf: 1, kdfIterations: 6, kdfMemory: 64, kdfParallelism: 4 };
const kdfMost = { kdf: 1, kdfIterations: 10, kdfMemory: 256, kdfParallelism: 16 };
const HEADER_KEY = "keykeeper local vault header v1";
const BODY_KEY = "keykeeper local vault body v1";

// The master password's bytes: what was typed in Unicode Normalization Form
// C, as UTF-8, and nothing else changed. An account's is used as typed: this
// is the one step that differs.
const passwordBytes = (typed) => utf8(typed.normalize("NFC"));

// The master key: Argon2id (version 0x13) of those bytes, with the salt's
// SHA-256, 32 bytes: an account's construction from there on (docs/core.md,
// "Keys from the master password"), with 16 random bytes where an account
// has its email.
const masterKeyOf = (password, salt, kdf) => masterKeyFrom(passwordBytes(password), salt, kdf);
const masterKeyFrom = (message, salt, kdf) =>
  argon2Sync("argon2id", {
    message,
    nonce: sha256(salt),
    memory: kdf.kdfMemory * 1024,
    passes: kdf.kdfIterations,
    parallelism: kdf.kdfParallelism,
    tagLength: 32,
  });
const stretch = (masterKey) => Buffer.concat([hkdfExpand(masterKey, "enc", 32), hkdfExpand(masterKey, "mac", 32)]);
const headerKeyOf = (userKey) => hkdfExpand(userKey, HEADER_KEY, 32);
const bodyKeyOf = (userKey) => hkdfExpand(userKey, BODY_KEY, 64);

// The file's start: the signature, the version, and the header's length.
const SIGNATURE = Buffer.from("KKVAULT\0", "latin1");
const start = (headerLength, { signature = SIGNATURE, version = 1 } = {}) => {
  const numbers = Buffer.alloc(8);
  numbers.writeUInt32BE(version, 0);
  numbers.writeUInt32BE(headerLength, 4);
  return Buffer.concat([signature, numbers]);
};
// The header, its fields in this order.
const headerText = (fields) =>
  JSON.stringify({
    vaultId: fields.vaultId,
    saved: fields.saved,
    kdf: fields.kdf.kdf,
    kdfIterations: fields.kdf.kdfIterations,
    kdfMemory: fields.kdf.kdfMemory,
    kdfParallelism: fields.kdf.kdfParallelism,
    salt: b64(fields.salt),
    key: fields.key,
    bodyLength: fields.body.length,
    bodySha256: b64(sha256(fields.body)),
    filesLength: fields.filesLength ?? 0,
  });
/** The whole file from a header as text, a body, and the key for the header's MAC. */
const fileOf = (header, body, headerKey, options) => {
  const head = Buffer.concat([start(Buffer.byteLength(header), options), utf8(header)]);
  return Buffer.concat([head, sha256(head), hmac(headerKey, head), body]);
};

/** A vault's keys from its master password, salt, settings, and user key. */
const keysOf = (name, password, salt, kdf, userKey) => {
  const masterKey = masterKeyOf(password, salt, kdf);
  const stretchedKey = stretch(masterKey);
  const keyIv = ivFor(`${name}: the user key`);
  return {
    password,
    salt,
    kdf,
    masterKey,
    stretchedKey,
    userKey,
    keyIv,
    key: type2(stretchedKey, keyIv, userKey),
    headerKey: headerKeyOf(userKey),
    bodyKey: bodyKeyOf(userKey),
  };
};
/** A vault's file: its body encrypted, and the header that says so. */
const save = (name, keys, { vaultId, saved, bodyText, filesLength = 0 }) => {
  const bodyIv = ivFor(`${name}: the body`);
  const body = type2File(keys.bodyKey, bodyIv, utf8(bodyText));
  const header = headerText({ vaultId, saved, kdf: keys.kdf, salt: keys.salt, key: keys.key, body, filesLength });
  return { saved, bodyText, bodyIv, body, header, file: fileOf(header, body, keys.headerKey) };
};
/** What a vector says of a vault's keys. */
const shownKeys = (keys) => ({
  password: keys.password,
  passwordBytes: b64(passwordBytes(keys.password)),
  salt: b64(keys.salt),
  argon2Salt: b64(sha256(keys.salt)),
  ...keys.kdf,
  masterKey: b64(keys.masterKey),
  stretchedKey: b64(keys.stretchedKey),
  userKey: b64(keys.userKey),
  keyIv: b64(keys.keyIv),
  key: keys.key,
  headerKey: b64(keys.headerKey),
  bodyKey: b64(keys.bodyKey),
});
/** What a vector says of a saved file. */
const shownSave = (made) => {
  const headLength = 16 + Buffer.byteLength(made.header);
  return {
    saved: made.saved,
    header: made.header,
    checksum: b64(made.file.subarray(headLength, headLength + 32)),
    headerMac: b64(made.file.subarray(headLength + 32, headLength + 64)),
    bodyText: made.bodyText,
    bodyIv: b64(made.bodyIv),
    file: b64(made.file),
  };
};

// Items as a sync has them (docs/core.md, "Items"): each value a type 2
// string under the user key, the rest as it is. `opens` collects what each
// string opens to, by item and by where it is in it.
const itemsUnder = (name, key) => {
  const opens = {};
  const value = (id, where, plain) => {
    if (plain == null) {
      return null;
    }
    (opens[id] ??= {})[where] = plain;
    return type2(key, ivFor(`${name}: ${id} ${where}`), utf8(plain));
  };
  const values = (id, where, plain) =>
    Object.fromEntries(Object.entries(plain).map(([k, v]) => [k, value(id, `${where}.${k}`, v)]));
  const item = (id, type, plain, rest = {}) => ({
    id,
    organizationId: null,
    folderId: null,
    type,
    key: null,
    favorite: false,
    reprompt: 0,
    creationDate: "2026-11-20T09:00:00.000Z",
    revisionDate: "2026-11-28T18:30:00.000Z",
    deletedDate: null,
    archivedDate: null,
    collectionIds: [],
    name: value(id, "name", plain.name),
    notes: value(id, "notes", plain.notes),
    fields: (plain.fields ?? []).map((f, i) => ({
      name: value(id, `fields.${i}.name`, f.name),
      value: value(id, `fields.${i}.value`, f.value),
      type: f.type,
      linkedId: f.linkedId ?? null,
    })),
    passwordHistory: plain.passwordHistory
      ? plain.passwordHistory.map((h, i) => ({
          password: value(id, `passwordHistory.${i}.password`, h.password),
          lastUsedDate: h.lastUsedDate,
        }))
      : null,
    ...rest,
  });
  const login = (id, l) => ({
    username: value(id, "login.username", l.username),
    password: value(id, "login.password", l.password),
    totp: value(id, "login.totp", l.totp),
    uris: (l.uris ?? []).map((u, i) => ({
      uri: value(id, `login.uris.${i}.uri`, u.uri),
      uriChecksum: value(id, `login.uris.${i}.uriChecksum`, b64(sha256(utf8(u.uri)))),
      match: u.match ?? null,
    })),
    fido2Credentials: l.passkey
      ? [{ ...values(id, "login.fido2Credentials.0", l.passkey), creationDate: "2026-11-21T10:00:00.000Z" }]
      : null,
    passwordRevisionDate: l.passwordRevisionDate ?? null,
    autofillOnPageLoad: null,
  });
  return { opens, value, values, item, login };
};

// The vault: one item of each kind, the kinds of field, an earlier
// password, a passkey, two attachments, an archived item, and one in the
// trash. Its passkey is RFC 6979's own P-256 example key (A.2.5).
const passkeyPrivate = Buffer.from("C9AFA9D845BA75166B5C215767B1D6934E50C3DB36E89B127B8A622B120F6721", "hex");
const passkeyPoint = p256Public(passkeyPrivate);
const passkeyPkcs8 = createPrivateKey({
  key: {
    kty: "EC",
    crv: "P-256",
    d: passkeyPrivate.toString("base64url"),
    x: passkeyPoint.x.toString("base64url"),
    y: passkeyPoint.y.toString("base64url"),
  },
  format: "jwk",
}).export({ type: "pkcs8", format: "der" });

const vaultId = "5b0f6c1e-2a37-4d88-9c41-7e6f0d3b2a19";
const ids = {
  folder: "f0000000-0000-4000-8000-000000000001",
  login: "10000000-0000-4000-8000-000000000001",
  note: "10000000-0000-4000-8000-000000000002",
  card: "10000000-0000-4000-8000-000000000003",
  identity: "10000000-0000-4000-8000-000000000004",
  sshKey: "10000000-0000-4000-8000-000000000005",
  bankAccount: "10000000-0000-4000-8000-000000000006",
  driversLicense: "10000000-0000-4000-8000-000000000007",
  passport: "10000000-0000-4000-8000-000000000008",
  archived: "10000000-0000-4000-8000-000000000009",
  trashed: "10000000-0000-4000-8000-00000000000a",
  removed: "10000000-0000-4000-8000-00000000000b",
};
const attachments = [
  {
    id: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
    fileName: "recovery-codes.txt",
    key: bytes(0x20, 64),
    plain: utf8("Recovery codes:\n1234-5678\n8765-4321\n"),
  },
  {
    id: "b2c3d4e5f60718293a4b5c6d7e8f90a1",
    fileName: "diagram.bin",
    key: bytes(0x60, 64),
    plain: bytes(0x00, 256),
  },
].map((a) => ({ ...a, iv: ivFor(`attachment ${a.id}`) }));
for (const a of attachments) {
  a.encrypted = type2File(a.key, a.iv, a.plain);
}
const filesLength = attachments.reduce((sum, a) => sum + a.encrypted.length, 0);

const mailLogin = {
  name: "Example Mail",
  notes: "Recovery codes are attached.",
  fields: [
    { name: "Account number", value: "12345", type: 0 },
    { name: "Recovery PIN", value: "8642", type: 1 },
    { name: "Remember me", value: "true", type: 2 },
    { name: "Sign-in name", value: null, type: 3, linkedId: 100 },
    { name: "keykeeper.expires", value: "2027-03-01", type: 0 },
  ],
  passwordHistory: [{ password: "not-a-real-password-0", lastUsedDate: "2026-11-25T08:00:00.000Z" }],
};
const mailSignIn = {
  username: "ana@example.test",
  password: "not-a-real-password-1",
  totp: "otpauth://totp/Example:ana?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=Example",
  uris: [
    { uri: "https://mail.example.test/login", match: null },
    { uri: "androidapp://test.example.mail", match: 3 },
  ],
  passwordRevisionDate: "2026-11-25T08:00:00.000Z",
  passkey: {
    credentialId: "0c2f6a8e-4d1b-4f3a-9e7c-5b8d2a1f6e40",
    keyType: "public-key",
    keyAlgorithm: "ECDSA",
    keyCurve: "P-256",
    keyValue: passkeyPkcs8.toString("base64url"),
    rpId: "mail.example.test",
    userHandle: bytes(0xa0, 16).toString("base64url"),
    userName: "ana@example.test",
    counter: "0",
    rpName: "Example Mail",
    userDisplayName: "Ana López",
    discoverable: "true",
  },
};

const keys = keysOf("vault", "six plain words, naïve and long", bytes(0x30, 16), kdfWritten, bytes(0x40, 64));
const under = itemsUnder("vault", keys.userKey);
const body = {
  name: under.value("vault", "name", "On this device"),
  folders: [
    {
      id: ids.folder,
      name: under.value(ids.folder, "name", "Home"),
      revisionDate: "2026-11-20T09:00:00.000Z",
    },
  ],
  ciphers: [
    under.item(ids.login, 1, mailLogin, {
      folderId: ids.folder,
      favorite: true,
      reprompt: 1,
      login: under.login(ids.login, mailSignIn),
      attachments: attachments.map((a, i) => ({
        id: a.id,
        fileName: under.value(ids.login, `attachments.${i}.fileName`, a.fileName),
        key: type2(keys.userKey, ivFor(`vault: attachment ${a.id}'s key`), a.key),
        size: String(a.encrypted.length),
      })),
    }),
    under.item(ids.note, 2, { name: "Gate code", notes: "4417#\nÜnïcödé, and a second line." }, { secureNote: { type: 0 } }),
    under.item(
      ids.card,
      3,
      { name: "Everyday card" },
      {
        card: under.values(ids.card, "card", {
          cardholderName: "Ana López",
          brand: "Visa",
          number: "4111111111111111",
          expMonth: "7",
          expYear: "2029",
          code: "123",
        }),
      },
    ),
    under.item(
      ids.identity,
      4,
      { name: "Ana at home" },
      {
        identity: under.values(ids.identity, "identity", {
          title: "Ms",
          firstName: "Ana",
          middleName: "María",
          lastName: "López",
          address1: "1 Example Street",
          address2: "Apartment 2",
          address3: null,
          city: "Springfield",
          state: "IL",
          postalCode: "62701",
          country: "US",
          company: "Example Co",
          email: "ana@example.test",
          phone: "+1 555 0100",
          ssn: "123-45-6789",
          username: "analopez",
          passportNumber: "X0000000",
          licenseNumber: "D000-0000-0000",
        }),
      },
    ),
    under.item(
      ids.sshKey,
      5,
      { name: "Build server" },
      {
        sshKey: under.values(ids.sshKey, "sshKey", {
          privateKey: "not-a-real-private-key",
          publicKey: "ssh-ed25519 not-a-real-public-key ana@example.test",
          keyFingerprint: "SHA256:not-a-real-fingerprint",
        }),
      },
    ),
    under.item(
      ids.bankAccount,
      6,
      { name: "Checking" },
      {
        bankAccount: under.values(ids.bankAccount, "bankAccount", {
          bankName: "Example Bank",
          nameOnAccount: "Ana López",
          accountType: "checking",
          accountNumber: "000123456789",
          routingNumber: "123456780",
          branchNumber: null,
          pin: "0000",
          swiftCode: "EXAMUS00",
          iban: null,
          bankContactPhone: "+1 555 0101",
        }),
      },
    ),
    under.item(
      ids.driversLicense,
      7,
      { name: "Driver's license" },
      {
        driversLicense: under.values(ids.driversLicense, "driversLicense", {
          firstName: "Ana",
          middleName: null,
          lastName: "López",
          dateOfBirth: "1990-01-02",
          licenseNumber: "D000-0000-0000",
          issuingCountry: "US",
          issuingState: "IL",
          issueDate: "2024-01-02",
          expirationDate: "2028-01-02",
          issuingAuthority: null,
          licenseClass: "D",
        }),
      },
    ),
    under.item(
      ids.passport,
      8,
      { name: "Passport" },
      {
        passport: under.values(ids.passport, "passport", {
          givenName: "Ana",
          surname: "López",
          dateOfBirth: "1990-01-02",
          sex: "F",
          birthPlace: "Springfield",
          nationality: "US",
          issuingCountry: "US",
          passportNumber: "X0000000",
          passportType: "P",
          nationalIdentificationNumber: null,
          issuingAuthority: null,
          issueDate: "2023-05-06",
          expirationDate: "2033-05-05",
        }),
      },
    ),
    under.item(
      ids.archived,
      1,
      { name: "Old forum" },
      {
        archivedDate: "2026-11-22T12:00:00.000Z",
        login: under.login(ids.archived, { username: "ana", password: "not-a-real-password-2" }),
      },
    ),
    under.item(
      ids.trashed,
      1,
      { name: "Closed shop" },
      {
        deletedDate: "2026-11-23T12:00:00.000Z",
        login: under.login(ids.trashed, { username: "ana", password: "not-a-real-password-3" }),
      },
    ),
  ],
  removed: [{ id: ids.removed, date: "2026-11-24T12:00:00.000Z" }],
  files: attachments.map((a) => ({ id: a.id, length: a.encrypted.length })),
};
const made = save("vault", keys, { vaultId, saved: 12, bodyText: JSON.stringify(body), filesLength });
const backup = Buffer.concat([made.file, ...attachments.map((a) => a.encrypted)]);

// A small vault for the rest: two logins, saved twice. Between the two
// saves, the first login's password changed.
const smallId = "0e7d1f52-6b84-4c0a-8f93-1d2c3b4a5968";
const smallItems = {
  first: "20000000-0000-4000-8000-000000000001",
  second: "20000000-0000-4000-8000-000000000002",
};
const smallBody = (name, key, firstPassword, history) => {
  const small = itemsUnder(name, key);
  return {
    opens: small.opens,
    text: JSON.stringify({
      name: small.value("vault", "name", "On this device"),
      folders: [],
      ciphers: [
        small.item(
          smallItems.first,
          1,
          { name: "Bank", passwordHistory: history },
          { login: small.login(smallItems.first, { username: "ana", password: firstPassword }) },
        ),
        small.item(
          smallItems.second,
          1,
          { name: "Forum" },
          { login: small.login(smallItems.second, { username: "ana", password: "not-a-real-password-5" }) },
        ),
      ],
      removed: [],
      files: [],
    }),
  };
};
const smallHistory = [{ password: "not-a-real-password-4", lastUsedDate: "2026-11-29T08:00:00.000Z" }];
// The floor's settings, so checking every case below is quick, and so the
// least that's opened is opened.
const smallKeys = keysOf("small vault", "correct horse battery staple 1", bytes(0x70, 16), kdfFloor, bytes(0x80, 64));
const before = smallBody("small vault, save 3", smallKeys.userKey, "not-a-real-password-4", null);
const after = smallBody("small vault, save 4", smallKeys.userKey, "not-a-real-password-6", smallHistory);
const save3 = save("small vault, save 3", smallKeys, { vaultId: smallId, saved: 3, bodyText: before.text });
const save4 = save("small vault, save 4", smallKeys, { vaultId: smallId, saved: 4, bodyText: after.text });

// A new master password: a new salt and a new user key, with every value
// encrypted again under it, saved as the next save. The vault's id stays.
const newKeys = keysOf("new password", "a different long phrase 2", bytes(0xb0, 16), kdfWritten, bytes(0xc0, 64));
const changed = smallBody("new password", newKeys.userKey, "not-a-real-password-6", smallHistory);
const save5 = save("new password", newKeys, { vaultId: smallId, saved: 5, bodyText: changed.text });

// Its PIN: DESIGN.md, "Unlock with a PIN", unchanged, with "local" where an
// account has its server's address (which always starts http:// or
// https://), the vault's id where an account has its id on the server, and
// the id this device made for the vault's folder.
const pinLabel = "keykeeper PIN unlock v1";
const pinFor = { server: "local", userId: smallId, account: "00112233445566778899aabbccddeeff" };
const pinFloor = { memoryMib: 64, iterations: 3, parallelism: 4 };
const pin = "2580";
const pinSalt = bytes(0x50, 16);
const pinIv = ivFor("the PIN's wrapped key");
const pinKey = argon2Sync("argon2id", {
  message: utf8(pin),
  nonce: pinSalt,
  memory: pinFloor.memoryMib * 1024,
  passes: pinFloor.iterations,
  parallelism: pinFloor.parallelism,
  tagLength: 32,
});
const pinInfo = [pinLabel, pinFor.server, pinFor.userId, pinFor.account].join("\0");
const pinWrappingKey = hkdfExpand(pinKey, pinInfo, 64);
const pinWrapped = type2(pinWrappingKey, pinIv, smallKeys.userKey);
const pinAsAccount = [pinLabel, "https://vault.example.test", pinFor.userId, pinFor.account].join("\0");

// Moving into an account: the vault's first login, opened with the vault's
// user key and encrypted again under the account's, new IVs throughout,
// with the mark that says which item it came from. The rest of the item as
// the import takes it.
const accountKey = bytes(0x05, 64);
const accountId = "6a1f0c2e-8b3d-4c5e-9f60-7a8b9c0d1e2f";
const marker = `${vaultId}/${ids.login}`;
const account = itemsUnder("account", accountKey);
const movedWhole = account.item(
  ids.login,
  1,
  { ...mailLogin, fields: [...mailLogin.fields, { name: "keykeeper.moved", value: marker, type: 0 }] },
  { favorite: true, reprompt: 1, login: account.login(ids.login, mailSignIn) },
);
const { id: _id, creationDate: _made, revisionDate: _changed, deletedDate: _deleted, collectionIds: _in, ...moved } = movedWhole;
const movedIn = { ...moved, encryptedFor: accountId, lastKnownRevisionDate: null };

// A vault from a later version that version 1 can still open: fields
// version 1 doesn't know, an item of a kind it doesn't know, and an
// attachment whose id isn't one (which must never become a path).
const later = itemsUnder("later", smallKeys.userKey);
const laterItem = "30000000-0000-4000-8000-000000000001";
const laterKind = "30000000-0000-4000-8000-000000000002";
const badAttachmentKey = bytes(0x11, 64);
const laterBody = {
  name: later.value("vault", "name", "On this device"),
  laterPart: { kept: [1, 2, 3] },
  folders: [],
  ciphers: [
    {
      ...later.item(
        laterItem,
        1,
        { name: "Example" },
        {
          login: {
            ...later.login(laterItem, { username: "ana", password: "not-a-real-password-7" }),
            laterValue: later.value(laterItem, "login.laterValue", "kept when the item is edited"),
          },
          attachments: [
            {
              id: "../../accounts",
              fileName: later.value(laterItem, "attachments.0.fileName", "notes.txt"),
              key: type2(smallKeys.userKey, ivFor("later: the attachment's key"), badAttachmentKey),
              size: "65",
            },
          ],
        },
      ),
      laterFlag: true,
    },
    later.item(laterKind, 99, { name: "A later kind" }, { later: { value: 1 } }),
  ],
  removed: [],
  files: [],
};
const laterMade = save("later", smallKeys, { vaultId: smallId, saved: 6, bodyText: JSON.stringify(laterBody) });

// Files that must be refused. `because` is what the reader answers:
// - notAVault: it doesn't start as one does;
// - newerApp: a later version, or a header with more in it than version 1's;
// - notWhole: shorter than it says it is;
// - damaged: its checksum, its body's hash, or a part's form is wrong;
// - tooLarge: a part is larger than version 1 takes;
// - weakKdf: settings version 1 doesn't use, whatever the password;
// - wrongPassword: the password (or the settings or salt it was used with)
//   doesn't open the key;
// - changed: the key opened, and the header's MAC isn't this vault's.
const refused = [];
const refuse = (name, because, file, about, extra = {}) =>
  refused.push({ name, because, about, ...extra, file: b64(file) });
const { vaultId: _v, ...rest } = JSON.parse(save4.header);
const header4 = { vaultId: smallId, ...rest };
const body4 = save4.body;
const head4 = 16 + Buffer.byteLength(save4.header);
const mac4 = save4.file.subarray(head4 + 32, head4 + 64);
/** Someone who can change the file but has no key: their header and body, the checksum put right, and the MAC left as it was. */
const edited = (header, newBody = body4) => {
  const text = typeof header === "string" ? header : JSON.stringify(header);
  const head = Buffer.concat([start(Buffer.byteLength(text)), utf8(text)]);
  return Buffer.concat([head, sha256(head), mac4, newBody]);
};
const withBody = (newBody) => ({ ...header4, bodyLength: newBody.length, bodySha256: b64(sha256(newBody)) });
const flipped = (buffer, at) => {
  const copy = Buffer.from(buffer);
  copy[at] ^= 1;
  return copy;
};

refuse("wrongPassword", "wrongPassword", save4.file, "The file as it was saved, with another password.", {
  password: "correct horse battery staple 2",
});
refuse("oldPassword", "wrongPassword", save5.file, "The file after a new master password, with the one before it.", {
  password: smallKeys.password,
});

// Weak, or too costly, but properly made by someone with the password:
// only the bounds refuse them, before anything is derived.
for (const [name, kdf] of [
  ["madeWithLessMemory", { kdf: 1, kdfIterations: 3, kdfMemory: 19, kdfParallelism: 4 }],
  ["madeWithFewerPasses", { kdf: 1, kdfIterations: 2, kdfMemory: 64, kdfParallelism: 4 }],
  ["madeWithFewerLanes", { kdf: 1, kdfIterations: 3, kdfMemory: 64, kdfParallelism: 1 }],
]) {
  const weakKeys = keysOf(name, smallKeys.password, smallKeys.salt, kdf, smallKeys.userKey);
  const weak = save(name, weakKeys, { vaultId: smallId, saved: 4, bodyText: after.text });
  refuse(name, "weakKdf", weak.file, "Made whole, with every key and MAC right, at settings under the floor.", { kdf });
}
for (const [name, kdf] of [
  ["tooMuchMemory", { kdf: 1, kdfIterations: 3, kdfMemory: 257, kdfParallelism: 4 }],
  ["tooManyPasses", { kdf: 1, kdfIterations: 11, kdfMemory: 64, kdfParallelism: 4 }],
  ["tooManyLanes", { kdf: 1, kdfIterations: 3, kdfMemory: 64, kdfParallelism: 17 }],
  // The rest in Argon2id's bounds, and the key made with Argon2id: only
  // `kdf` says it isn't.
  ["pbkdf2", { ...kdfFloor, kdf: 0 }],
]) {
  const text = headerText({
    vaultId: smallId,
    saved: 4,
    kdf,
    salt: smallKeys.salt,
    key: smallKeys.key,
    body: body4,
  });
  refuse(
    name,
    "weakKdf",
    fileOf(text, body4, smallKeys.headerKey),
    "Settings outside what version 1 uses, under a right header MAC: refused before anything is derived, or any memory taken.",
    { kdf },
  );
}

// Changed by someone with no key, who puts the checksum right.
const weakenedKeys = keysOf("a file at 6 passes", smallKeys.password, smallKeys.salt, kdfWritten, smallKeys.userKey);
const strong = save("a file at 6 passes", weakenedKeys, { vaultId: smallId, saved: 4, bodyText: after.text });
const strongHead = 16 + Buffer.byteLength(strong.header);
const lowered = utf8(strong.header.replace('"kdfIterations":6', '"kdfIterations":3'));
const loweredHead = Buffer.concat([start(lowered.length), lowered]);
refuse(
  "kdfLowered",
  "wrongPassword",
  Buffer.concat([
    loweredHead,
    sha256(loweredHead),
    strong.file.subarray(strongHead + 32, strongHead + 64),
    strong.body,
  ]),
  "A file made at 6 passes, changed to say 3, which is allowed: the right password makes another key. With the user key itself (a PIN or biometrics), it's `changed`.",
  { alsoWithUserKey: "changed" },
);
refuse(
  "saltChanged",
  "wrongPassword",
  edited({ ...header4, salt: b64(flipped(smallKeys.salt, 0)) }),
  "Another salt: the right password makes another key. With the user key itself, it's `changed`.",
  { alsoWithUserKey: "changed" },
);
refuse(
  "savedLowered",
  "changed",
  edited({ ...header4, saved: 3 }),
  "The count of saves lowered, so an old copy looks like the newest, or the newest like an old one.",
);
refuse(
  "vaultIdChanged",
  "changed",
  edited({ ...header4, vaultId: "11111111-2222-4333-8444-555555555555" }),
  "Another vault's id.",
);
refuse(
  "oldItemPutBack",
  "changed",
  edited(withBody(save3.body), save3.body),
  "Save 3's body, where the first login has its earlier password, under save 4's header, with its length and hash put right. A swapped or replaced item, or one taken out, can only be done this way or the next, since the items aren't apart in the file.",
);
// The same length as save 4's body, so the header needn't change at all.
const sameLength = smallBody("small vault, another save 4", smallKeys.userKey, "not-a-real-password-8", smallHistory);
const another4 = save("small vault, another save 4", smallKeys, { vaultId: smallId, saved: 4, bodyText: sameLength.text });
if (another4.body.length !== body4.length) {
  throw new Error("the other save's body isn't the same length");
}
refuse(
  "anotherSavesBody",
  "damaged",
  Buffer.concat([save4.file.subarray(0, head4 + 64), another4.body]),
  "Save 4's header, untouched and its MAC right, over a body of the same length that this vault's own body key made for another save. The body's own MAC is right too: only its hash in the header says it isn't this save's.",
);
const swappedBlocks = Buffer.from(body4);
body4.copy(swappedBlocks, 49 + 16, 49 + 32, 49 + 48);
body4.copy(swappedBlocks, 49 + 32, 49 + 16, 49 + 32);
refuse(
  "bodyBlocksSwapped",
  "changed",
  edited(withBody(swappedBlocks), swappedBlocks),
  "Two blocks of the body's ciphertext swapped, with its hash put right.",
);
refuse(
  "oldKeyUnderNewBody",
  "changed",
  edited({ ...withBody(save5.body), saved: 5 }, save5.body),
  "The key and salt from before a new master password, over the body from after it, opened with the old password: that gives the old user key, which made no MAC for this header.",
);
refuse(
  "anotherVaultsMac",
  "changed",
  fileOf(save4.header, body4, headerKeyOf(bytes(0x99, 64))),
  "A MAC under another vault's header key.",
);
refuse(
  "macUnderTheUserKey",
  "changed",
  fileOf(save4.header, body4, smallKeys.userKey),
  "A MAC under the user key itself, not the header key made from it.",
);
const bodyUnderUserKey = type2File(smallKeys.userKey, ivFor("a body under the user key"), utf8(after.text));
const bodyUnderUserKeyHeader = headerText({
  vaultId: smallId,
  saved: 4,
  kdf: smallKeys.kdf,
  salt: smallKeys.salt,
  key: smallKeys.key,
  body: bodyUnderUserKey,
});
refuse(
  "bodyUnderTheUserKey",
  "damaged",
  fileOf(bodyUnderUserKeyHeader, bodyUnderUserKey, smallKeys.headerKey),
  "A body under the user key itself, not the body key made from it, with the rest right.",
);

// Damaged, as a failing disk or a copy that stopped would.
const notThePassword = { password: "correct horse battery staple 2" };
refuse(
  "headerDamaged",
  "damaged",
  flipped(save4.file, 60),
  "One bit of the header, the checksum as it was. The password here is wrong too: damage is found before any password is used, and is never called a wrong password.",
  notThePassword,
);
refuse("checksumDamaged", "damaged", flipped(save4.file, head4 + 5), "One bit of the checksum.");
refuse(
  "bodyDamaged",
  "damaged",
  flipped(save4.file, save4.file.length - 1),
  "The body's last bit. The password here is wrong too: the body's hash, in the header, says so before any password is used.",
  notThePassword,
);
refuse("somethingAfterTheEnd", "damaged", Buffer.concat([save4.file, Buffer.from([0])]), "A byte after the end.");

// Another form.
const reversioned = (version, options = {}) => fileOf(save4.header, body4, smallKeys.headerKey, { version, ...options });
refuse("version2", "newerApp", reversioned(2), "A later version, with its checksum and MAC right.");
refuse("version0", "notAVault", reversioned(0), "No version has been 0.");
refuse("versionLargest", "newerApp", reversioned(0xffffffff), "The largest version 4 bytes hold: -1 to a reader that takes them as signed.");
refuse(
  "headerEmpty",
  "damaged",
  fileOf("", body4, smallKeys.headerKey),
  "A header 0 bytes long, with its checksum and MAC right.",
);
refuse(
  "headerLongest",
  "tooLarge",
  Buffer.concat([start(0xffffffff), Buffer.alloc(64)]),
  "The longest header 4 bytes can say: -1 to a reader that takes them as signed, which is under every limit.",
);
refuse(
  "anotherSignature",
  "notAVault",
  reversioned(1, { signature: Buffer.from("KKVAULTX", "latin1") }),
  "It doesn't start as a vault does.",
);
refuse(
  "headerTooLong",
  "tooLarge",
  Buffer.concat([start(limits.headerBytes + 1), Buffer.alloc(64)]),
  "A header said to be one byte longer than version 1 takes: refused from its first 16 bytes, before the rest is read.",
);
const signedHeader = (text) => fileOf(text, body4, smallKeys.headerKey);
refuse(
  "bodyTooLong",
  "tooLarge",
  signedHeader(JSON.stringify({ ...header4, bodyLength: limits.bodyBytes + 1 })),
  "A body said to be one byte longer than version 1 takes: refused before any of it is read.",
);
refuse(
  "filesTooLong",
  "tooLarge",
  signedHeader(JSON.stringify({ ...header4, filesLength: limits.filesBytes + 1 })),
  "Attachments said to be one byte longer than version 1 takes.",
);
refuse(
  "headerFieldUnknown",
  "newerApp",
  signedHeader(JSON.stringify({ ...header4, keyFile: true })),
  "A field version 1 doesn't have, under a right MAC: it may be one that must not be ignored.",
);
refuse(
  "headerFieldTwice",
  "damaged",
  signedHeader(save4.header.replace('"kdfIterations":3', '"kdfIterations":3,"kdfIterations":10')),
  "A field twice, which two readers could read two ways.",
);
const { kdfParallelism: _lanes, ...withoutLanes } = header4;
refuse("headerFieldMissing", "damaged", signedHeader(JSON.stringify(withoutLanes)), "A field missing.");
refuse(
  "keyTooShort",
  "damaged",
  signedHeader(
    JSON.stringify({ ...header4, key: type2(smallKeys.stretchedKey, ivFor("a 32-byte key"), bytes(0x80, 32)) }),
  ),
  "A 32-byte key where the 64-byte user key belongs, under the right password.",
);
refuse(
  "keyWithNoMac",
  "damaged",
  signedHeader(JSON.stringify({ ...header4, key: `0.${smallKeys.key.slice(2).split("|").slice(0, 2).join("|")}` })),
  "The key as a type 0 string, which has no MAC.",
);

// Each number in the header: in every form but the one it may have, and
// out of its range, including numbers that a reader with too few bits, or
// one that reads them as floating point, would take for the right one. Each
// is under a right checksum and MAC, so only the number is refused. These
// are save 4's header with one number changed, as text: the file is the
// start, the header, its checksum, its MAC under save 4's header key, and
// save 4's body.
const numberFields = ["saved", "kdf", "kdfIterations", "kdfMemory", "kdfParallelism", "bodyLength", "filesLength"];
const withNumber = (field, text) => {
  const pattern = new RegExp(`"${field}":\\d+`, "g");
  if (save4.header.match(pattern)?.length !== 1) {
    throw new Error(`the header doesn't have ${field} once`);
  }
  return save4.header.replace(pattern, `"${field}":${text}`);
};
const headers = [];
const refuseNumber = (field, text, because, about) =>
  headers.push({ field, number: text, because, about, header: withNumber(field, text) });
for (const field of numberFields) {
  const right = header4[field];
  refuseNumber(field, `${right}.0`, "damaged", "A fraction, though it's a whole number.");
  refuseNumber(field, `${right}e0`, "damaged", "An exponent, though it's the same number.");
  refuseNumber(field, `${right}E+0`, "damaged", "An exponent, the other way.");
  refuseNumber(field, `-${right}`, "damaged", "A minus sign (-0 is 0 to many readers).");
  refuseNumber(field, `+${right}`, "damaged", "A plus sign.");
  refuseNumber(field, `0${right}`, "damaged", "A leading zero.");
  refuseNumber(field, `"${right}"`, "damaged", "A string.");
  refuseNumber(field, "null", "damaged", "Nothing.");
  refuseNumber(field, `${MOST}.4`, "damaged", "A fraction that floating point rounds to 2^53 - 1.");
  refuseNumber(field, `${2n ** 53n}`, "damaged", "2^53: one over the most any number may be.");
  refuseNumber(field, `${2n ** 53n + 1n}`, "damaged", "2^53 + 1, which floating point reads as 2^53.");
  refuseNumber(field, `${2n ** 64n + BigInt(right)}`, "damaged", "The right number and 2^64: the right one to a reader that drops what's over 64 bits.");
}
refuseNumber("saved", "0", "damaged", "Never saved.");
for (const field of ["kdf", "kdfIterations", "kdfMemory", "kdfParallelism"]) {
  refuseNumber(field, `${2 ** 32 + header4[field]}`, "weakKdf", "The right number and 2^32: the right one to a reader with 32 bits.");
}
for (const field of ["bodyLength", "filesLength"]) {
  refuseNumber(field, `${2 ** 32 + header4[field]}`, "tooLarge", "The right number and 2^32: the right one to a reader with 32 bits.");
}
// Each number but bodyLength, whose body would be 64 MiB, as large as it
// may be. filesLength, 2^31, is more than 32
// signed bits hold. Opened with the user key, so nothing is derived at
// these settings (a key under them isn't in the header).
const mostFiles = limits.filesBytes;
const edgeHeader = headerText({
  vaultId: smallId,
  saved: MOST,
  kdf: kdfMost,
  salt: smallKeys.salt,
  key: smallKeys.key,
  body: body4,
  filesLength: mostFiles,
});

// A vault whose master password is typed three ways that look the same:
// composed (which is NFC already), decomposed, and a mix with other
// characters that NFC replaces. Every character is old enough that any
// Unicode version's NFC is the same. Its spaces, capitals, full-width
// letter, and ligature stay as they are: trimming, folding case, or NFKC
// would change them, and NFD the rest.
const typedComposed = " \u00c5ngstr\u00f6m caf\u00e9 \ud55c\uae00 q\u0323\u0307 \u0915\u093c \uff21\ufb01 ";
const typedDecomposed =
  " A\u030angstro\u0308m cafe\u0301 \u1112\u1161\u11ab\u1100\u1173\u11af q\u0323\u0307 \u0915\u093c \uff21\ufb01 ";
const typedMixed =
  " \u212bngstr\u00f6m cafe\u0301 \u1112\u1161\u11ab\uae00 q\u0307\u0323 \u0958 \uff21\ufb01 ";
for (const typed of [typedComposed, typedDecomposed, typedMixed]) {
  // Written out above, not taken from this Node's Unicode.
  if (!passwordBytes(typed).equals(utf8(typedComposed))) {
    throw new Error("a typed form isn't the same in NFC");
  }
}
const nfcKeys = keysOf("a password in NFC", typedComposed, bytes(0xd0, 16), kdfFloor, bytes(0x10, 64));
const nfcBody = smallBody("a password in NFC", nfcKeys.userKey, "not-a-real-password-9", null);
const nfcId = "c2a9d1b0-5e47-4f36-8a1d-9b0c7e5f2d64";
const nfcSave = save("a password in NFC", nfcKeys, { vaultId: nfcId, saved: 1, bodyText: nfcBody.text });
const codePoints = (text) => [...text].map((c) => c.codePointAt(0).toString(16).padStart(4, "0")).join(" ");
const typedForm = (name, about, typed) => {
  const asTyped = masterKeyFrom(utf8(typed), nfcKeys.salt, nfcKeys.kdf);
  return {
    name,
    about,
    codePoints: codePoints(typed),
    utf8: b64(utf8(typed)),
    masterKeyWithoutNfc: b64(asTyped),
    sameWithoutNfc: asTyped.equals(nfcKeys.masterKey),
  };
};
const typedForms = [
  typedForm("composed", "Already in NFC: the only form that opens it with or without normalizing.", typedComposed),
  typedForm("decomposed", "Each accent after its letter, and each Hangul syllable as its parts.", typedDecomposed),
  typedForm(
    "mixed",
    "Some of each, the angstrom sign (U+212B) for the letter, two marks in the other order, and a Devanagari letter that NFC takes apart (U+0958).",
    typedMixed,
  ),
];
if (typedForms.map((form) => form.sameWithoutNfc).join() !== "true,false,false") {
  throw new Error("skipping NFC doesn't change the key where it should");
}
const otherPasswords = [
  ["trimmed", "Without the space at each end.", typedComposed.trim()],
  ["lowerCase", "In lower case.", typedComposed.toLowerCase()],
  ["nfkc", "In NFKC, which makes the full-width letter and the ligature plain ones.", typedComposed.normalize("NFKC")],
  ["withoutAccents", "Without its accents.", typedComposed.normalize("NFD").replace(/[\u0300-\u036f]/g, "")],
].map(([name, about, text]) => ({ name, about, codePoints: codePoints(text), utf8: b64(utf8(text)) }));

// Setting a password: what the app answers before it asks whether it's
// strong. Each `utf8` is what was typed, as bytes.
const setting = [
  ["ok", "12 characters.", utf8("caf\u00e9 au lait"), 12],
  ["ok", "The same 12, decomposed: 13 code points as typed, and 12 in NFC.", utf8("cafe\u0301 au lait"), 12],
  ["tooShort", "12 code points as typed, and 11 in NFC: the count is after NFC.", utf8("cafe\u0301 au lai"), 11],
  ["tooShort", "6 emoji: 6 code points, though 12 of UTF-16's units and 24 bytes.", utf8("\u{1f511}".repeat(6)), 6],
  [
    "ok",
    "2 of what a person sees as one character (a family, joined by U+200D), 14 code points: code points are what's counted.",
    utf8("\u{1f468}\u200d\u{1f469}\u200d\u{1f467}\u200d\u{1f466}".repeat(2)),
    14,
  ],
  ["ok", "12 spaces: nothing is trimmed (and it isn't strong).", utf8(" ".repeat(12)), 12],
  ["ok", "A private-use character, which is assigned and never changes.", utf8("private use \ue000"), 13],
  [
    "unassigned",
    "U+40000, in a plane with nothing assigned: a later Unicode could give it properties that change its NFC.",
    utf8("unassigned \u{40000}"),
    null,
  ],
  ["unassigned", "U+FDD0, a noncharacter: never assigned.", utf8("noncharacter \ufdd0"), null],
  ["notText", "U+0000, where a C string would end.", utf8("a zero byte \u0000 in it"), null],
  ["notText", "U+FFFD, which broken text becomes, whatever it was.", utf8("replaced \ufffd here"), null],
  [
    "notText",
    "Bytes that aren't UTF-8 (half a surrogate pair): refused, never replaced.",
    Buffer.concat([utf8("half a pair "), Buffer.from([0xed, 0xa0, 0xbd])]),
    null,
  ],
  ["notText", "Bytes that aren't UTF-8 (cut in the middle of a letter).", utf8("cut short caf\u00e9").subarray(0, -1), null],
].map(([answer, about, typed, counted]) => ({
  answer,
  about,
  utf8: b64(typed),
  ...(counted == null ? {} : { counted }),
}));

const cutAt = [
  0,
  7,
  8,
  15,
  16,
  16 + 40,
  head4 - 1,
  head4,
  head4 + 31,
  head4 + 63,
  head4 + 64,
  head4 + 64 + 49,
  save4.file.length - 16,
  save4.file.length - 1,
];

const vectors = {
  about:
    'A vault with no account and no server (DESIGN.md, "On this device only"). Made by make-local-vault-v1.mjs. Binary values are base64; `header`, `bodyText`, and `record` are the text itself (UTF-8).',
  format: {
    about:
      "The file: `signature` (8 bytes), the version (4 bytes, big-endian), the header's length (4 bytes, big-endian), the header (JSON), the checksum (SHA-256 of everything before it), the header's MAC (HMAC-SHA256 of the same bytes, under the header key), then the body, `bodyLength` bytes of it: upstream's encrypted file format under the body key. A backup has the attachments' encrypted files after that, in the order the body's `files` lists them, `filesLength` bytes in all.",
    signature: b64(SIGNATURE),
    version: 1,
    limits,
    headerNumbers: {
      about: "Each number's least and most. bodyLength is also 1 more than a multiple of 16, which its most here is.",
      saved: [1, MOST],
      kdf: [kdfFloor.kdf, kdfMost.kdf],
      kdfIterations: [kdfFloor.kdfIterations, kdfMost.kdfIterations],
      kdfMemory: [kdfFloor.kdfMemory, kdfMost.kdfMemory],
      kdfParallelism: [kdfFloor.kdfParallelism, kdfMost.kdfParallelism],
      bodyLength: [65, limits.bodyBytes - 15],
      filesLength: [0, limits.filesBytes],
    },
    kdfFloor,
    kdfWritten,
    kdfMost,
    headerKeyInfo: HEADER_KEY,
    bodyKeyInfo: BODY_KEY,
  },
  vault: {
    about:
      "masterKey is Argon2id (version 0x13) of passwordBytes (`password` in Unicode Normalization Form C, as UTF-8) with argon2Salt, the SHA-256 of the 16 salt bytes. stretchedKey is HKDF-Expand-SHA256 of it with info \"enc\" (32 bytes), then \"mac\" (32 bytes). key is userKey as a type 2 string under stretchedKey with keyIv. headerKey (32 bytes) and bodyKey (64 bytes) are HKDF-Expand-SHA256 with the 64-byte userKey as the PRK and each info in `format`. `opens` is what each of the body's strings opens to with userKey, by item (or folder, or \"vault\") and where it is in it. `attachments` are the files beside the vault's; `backup` is the file with them after it.",
    vaultId,
    ...shownKeys(keys),
    ...shownSave(made),
    opens: under.opens,
    attachments: attachments.map((a) => ({
      id: a.id,
      fileName: a.fileName,
      key: b64(a.key),
      iv: b64(a.iv),
      plain: b64(a.plain),
      encrypted: b64(a.encrypted),
    })),
    backup: b64(backup),
    passkeyPublic: { x: b64(passkeyPoint.x), y: b64(passkeyPoint.y) },
  },
  saves: {
    about:
      "A small vault saved twice, at the floor's settings. The same keys, with a new IV for everything that's encrypted again: between save 3 and save 4 the first login's password changed and the old one went in its history.",
    vaultId: smallId,
    ...shownKeys(smallKeys),
    save3: { ...shownSave(save3), opens: before.opens },
    save4: { ...shownSave(save4), opens: after.opens },
  },
  newPassword: {
    about:
      "`saves`' vault after a new master password: the same vaultId, a new salt, a new user key (so a new header key and body key), and every value encrypted again under it. `opens` is the same as save 4's. The old password, and the old user key, open none of it.",
    vaultId: smallId,
    ...shownKeys(newKeys),
    save5: { ...shownSave(save5), opens: changed.opens },
  },
  password: {
    about:
      "A vault whose master password is typed three ways, each of which opens it. passwordBytes (what Argon2id takes) is every form in NFC. The forms are given as bytes and code points, since an editor may show them, or change them, as one. masterKeyWithoutNfc is what each gives as typed, with the same salt and settings: sameWithoutNfc is false where that's another key, so a reader that doesn't normalize can't open the vault with that form. None of `others` opens it: NFC is all that's done to a password.",
    vaultId: nfcId,
    ...shownKeys(nfcKeys),
    save1: { ...shownSave(nfcSave), opens: nfcBody.opens },
    typed: typedForms,
    others: otherPasswords,
    setting: {
      about:
        "What's answered when someone sets a master password, from its bytes and before its strength: notText (not UTF-8, or U+0000 or U+FFFD in it), then unassigned (a code point with no character in the app's Unicode version, noncharacters included), then tooShort (under 12 code points in NFC, `counted`), else ok.",
      fewest: 12,
      cases: setting,
    },
    unicode17: {
      about:
        "The least Unicode version an app that opens version 1 has is 17.0. There, U+1ACF is a mark that NFC moves after U+0323, so this is U+1EA1 U+1ACF. To Unicode 15's NFC, U+1ACF isn't assigned yet, and the text stays as it was typed: a password set there would no longer open once the app had 17.0, which is why one with an unassigned code point is never set.",
      codePoints: codePoints("a\u1acf\u0323"),
      utf8: b64(utf8("a\u1acf\u0323")),
      nfcUtf8: b64(utf8("\u1ea1\u1acf")),
      unicode15Utf8: b64(utf8("a\u1acf\u0323")),
    },
  },
  pin: {
    about:
      "The PIN of `saves`' vault: pin-unlock-v1.json's construction unchanged (the PIN as typed, never normalized), with `server` always \"local\", `userId` the vault's id, and `account` the id this device made for its folder. madeFor is the SHA-256 of the header's `key` as text. asAnAccounts is the same PIN's wrapping key for an account with that id on a server: another key, which doesn't open `wrapped`.",
    pin,
    salt: b64(pinSalt),
    ...pinFloor,
    pinKey: b64(pinKey),
    label: pinLabel,
    ...pinFor,
    info: b64(utf8(pinInfo)),
    wrappingKey: b64(pinWrappingKey),
    iv: b64(pinIv),
    wrapped: pinWrapped,
    record: JSON.stringify({ version: 1, salt: b64(pinSalt), ...pinFloor, wrapped: pinWrapped }),
    madeFor: b64(sha256(utf8(smallKeys.key))),
    asAnAccounts: { server: "https://vault.example.test", wrappingKey: b64(hkdfExpand(pinKey, pinAsAccount, 64)) },
  },
  move: {
    about:
      "`vault`'s first login as it's sent to an account: every value opened with the vault's user key and encrypted again under the account's, none of them the same string, and `keykeeper.moved` naming the vault and the item it came from. `opens` is what the account's key opens. Neither the vault's keys nor anything under them is in it.",
    from: ids.login,
    marker,
    accountId,
    accountUserKey: b64(accountKey),
    item: movedIn,
    opens: account.opens[ids.login],
  },
  largestNumbers: {
    about:
      "Each of the header's numbers but bodyLength (whose body would be 64 MiB) as large as it may be, under a right checksum and MAC, over save 4's body, which opens with `saves`' user key (nothing is derived: the key isn't made at these settings). They're read as exactly these. With `saved` as large as it may be, the vault opens and can't be saved: a save is refused and the file stays as it is, and the count never wraps or starts again. filesLength is 2^31, more than 32 signed bits hold.",
    saved: MOST,
    ...kdfMost,
    filesLength: mostFiles,
    header: edgeHeader,
    file: b64(fileOf(edgeHeader, body4, smallKeys.headerKey)),
  },
  laterVersion: {
    about:
      "A file version 1 opens (`saves`' keys), with what version 1 doesn't know in it: the body's laterPart, the item's laterFlag, its login's laterValue, and an item of kind 99. Editing an item keeps all of it. The attachment's id isn't 32 lowercase hex digits, so it's listed as one that can't be opened and never becomes part of a path.",
    ...shownSave(laterMade),
    opens: later.opens,
    edited: laterItem,
    unknownKind: laterKind,
    badAttachmentId: "../../accounts",
  },
  refused: {
    about:
      "Each `file` must be refused, with `because`, opened with `password` where it has one and `saves`' password otherwise; one with alsoWithUserKey is also opened with `saves`' user key, as a PIN or biometrics would, and refused with that. `because` is notAVault (it doesn't start as one), newerApp, notWhole (shorter than it says), damaged (said before the password where it can be), tooLarge (before it's read), weakKdf (before anything is derived), wrongPassword, or changed (the key opened, and the header's MAC isn't this vault's).",
    cases: refused,
    headersAbout:
      "Each of these must be refused the same way, with `saves`' password, and `saves`' user key. `header` is save 4's with `field` as `number`, so it's under a right checksum and MAC: the file is the signature, the version, this header's length, the header, its checksum, its MAC under `saves.headerKey`, and save 4's body. A number is digits only, 0 or with no leading zero, and at most 9007199254740991 (2^53 - 1): anything else is damaged. Then its own range.",
    headers,
    cutAbout:
      "`saves.save4.file` cut to each of these lengths is refused before a password is asked for: notAVault when it's shorter than the signature, else notWhole.",
    cutAt,
    backupCutAt: backup.length - 100,
    backupCutAbout:
      "`vault.backup` cut to this length, which is inside its last attachment: the items open, the first attachment is there, and the last is listed as missing.",
    swappedAttachments: {
      about:
        "One attachment's encrypted file in place of another: refused under that attachment's own key. The items, and the other attachments, open.",
      id: attachments[0].id,
      encrypted: b64(attachments[1].encrypted),
    },
  },
};
process.stdout.write(`${JSON.stringify(vectors, null, 2)}\n`);
