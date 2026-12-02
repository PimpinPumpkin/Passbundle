// The start of the autofill corpus: fixture login pages on made-up
// *.example.test hosts, served by fixture-server.mjs over real local HTTPS,
// filled by the real extension. No live network.
import type { BrowserContext, Page } from "@playwright/test";

import { brand } from "../paths.mjs";

import {
  createAccount,
  expect,
  logInPopup,
  openPopup,
  test,
  userFor,
  type User,
} from "./support/extension";
import {
  addLogin,
  codeFieldId,
  extensionFrame,
  hasElementDeep,
  hasNotificationBar,
  chooseFirstInlineMenuItem,
  offeredPassword,
  savePromptReport,
  waitForExtensionScan,
} from "./support/autofill";

// Each test creates an account, logs the extension in, and calibrates the save
// detector before the actual check, so allow more than the default 30 seconds.
test.describe.configure({ timeout: 120_000 });

test("fills a simple login form from the icon inside the field", async ({
  context,
  extensionId,
}, testInfo) => {
  const user = userFor("fill", testInfo.repeatEachIndex);
  const site = "https://login.example.test";
  const web = await createAccount(context, user);
  await addLogin(web, {
    name: "Example login",
    username: "alice-example",
    password: "not-a-real-password-1",
    uri: site,
  });
  await web.close();
  await logInPopup(await openPopup(context, extensionId), user);

  const page = await context.newPage();
  await page.goto(`${site}/simple-login.html`);
  await page.getByLabel("Username").click();

  // The extension draws its button inside the field from its own frame, inside
  // a closed shadow root, so find the frame by URL.
  const buttonFrame = await extensionFrame(page, "menu-button.html");
  await expect
    .poll(() =>
      hasElementDeep(context, buttonFrame, (n) => {
        const attrs = n.attributes ?? [];
        const i = attrs.indexOf("data-brand");
        return n.nodeName === "svg" && i >= 0 && attrs[i + 1] === brand.name;
      }),
    )
    .toBe(true);

  // Keyboard path: ArrowDown moves into the menu, Enter fills the first match.
  await chooseFirstInlineMenuItem(context, page, "Example login");

  await expect(page.getByLabel("Username")).toHaveValue("alice-example");
  await expect(page.getByLabel("Password")).toHaveValue("not-a-real-password-1");
});

// The extension's background and every open extension page share one
// decrypted copy of the vault, and a vault page left open (here the popup as a
// tab) could write its copy from just before a save after it. A login saved
// from the save prompt is in the menu inside the field at once, with the
// vault open (DESIGN.md, "Passkeys", "A passkey saved a moment before").
test("a login saved from the save prompt, with the vault open in a tab, is in the menu inside the field at once", async ({
  context,
  extensionId,
}, testInfo) => {
  const user = userFor("saved-vault-open", testInfo.repeatEachIndex);
  const site = "https://saved.example.test";
  await (await createAccount(context, user)).close();
  await logInPopup(await openPopup(context, extensionId), user);

  const page = await context.newPage();
  await page.goto(`${site}/simple-login.html`);
  await waitForExtensionScan(context, page, "username");
  await page.getByLabel("Username").fill("ana-saved");
  const password = page.getByLabel("Password");
  await password.fill("a-new-password-1");
  await password.press("Enter");
  await page.waitForURL(`${site}/signed-in.html`);
  await expect.poll(() => hasNotificationBar(page), { timeout: 10_000 }).toBe(true);
  const bar = page.frames().find((f) => f.url().includes("notification/bar.html"))!;
  await bar.getByRole("button", { name: "Save", exact: true }).click();
  // Word for word: the prompt itself reads "Save login" beside this site's
  // name, saved.example.test, which a looser match takes for "Login saved".
  // If it never does, the failure says what the prompt shows instead and
  // whether the save got to the background.
  await expect(bar.getByText("Login saved", { exact: true }))
    .toBeVisible()
    .catch(async (error: Error) => {
      throw new Error(`${error.message}\n${await savePromptReport(context, page, bar)}`);
    });

  // At once: the sign-in page again, and the login in its menu.
  const again = await context.newPage();
  await again.goto(`${site}/simple-login.html`);
  await again.getByLabel("Username").click();
  await chooseFirstInlineMenuItem(context, again, "saved.example.test");
  await expect(again.getByLabel("Username")).toHaveValue("ana-saved");
  await expect(again.getByLabel("Password")).toHaveValue("a-new-password-1");
});

// Calibration, not the thing under test: a real password change on the login
// page must prompt, which proves the save detector is alive in this browser.
// Upstream's detector itself sometimes misses a prompt (see DESIGN.md), so this
// gets up to three tries, each in a fresh tab that is then closed so its
// pending prompt can't show up later. If all three miss, the run is broken and
// the test fails here instead of passing for the wrong reason.
async function proveSaveDetectorWorks(context: BrowserContext, site: string) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const control = await context.newPage();
    await control.goto(`${site}/simple-login.html`);
    await waitForExtensionScan(context, control, "username");
    await control.getByLabel("Username").fill("alice-example");
    await control.getByLabel("Password").fill(`a-changed-password-${attempt}`);
    await control.getByRole("button", { name: "Sign in" }).click();
    const prompted = await expect
      .poll(() => hasNotificationBar(control), { timeout: 10_000 })
      .toBe(true)
      .then(() => true)
      .catch(() => false);
    await control.close();
    if (prompted) return;
  }
  throw new Error("No save prompt for a real password change in three tries: the detector isn't working.");
}

async function setUpSavedLogin(context: BrowserContext, extensionId: string, user: User, site: string) {
  const web = await createAccount(context, user);
  await addLogin(web, {
    name: "Example login",
    username: "alice-example",
    password: "not-a-real-password-1",
    uri: site,
  });
  await web.close();
  await logInPopup(await openPopup(context, extensionId), user);
}

// A site that answers a sign-in at once (fixture-server.mjs answers every
// request at once), signed in to by a quick typist: the last character, then
// Enter. Upstream lost the prompt when the page after the sign-in had loaded
// before the extension started waiting for it, and offered the password
// without the characters typed in the last tenth of a second before Enter
// (DESIGN.md, "Missed save prompts on fast sites"). Every sign-in here must
// prompt, with the password as typed: no tries again.
test("offers to update a password on a site that answers at once, every time, with every character typed", async ({
  context,
  extensionId,
}, testInfo) => {
  const site = "https://login.example.test";
  await setUpSavedLogin(context, extensionId, userFor("instant-site", testInfo.repeatEachIndex), site);

  for (let attempt = 1; attempt <= 5; attempt++) {
    const page = await context.newPage();
    await page.goto(`${site}/simple-login.html`);
    await waitForExtensionScan(context, page, "username");
    await page.getByLabel("Username").fill("alice-example");
    const password = page.getByLabel("Password");
    await password.fill(`a-changed-password-${attempt}`);
    await password.press("X");
    await password.press("Enter");
    await page.waitForURL(`${site}/signed-in.html`);
    await expect
      .poll(() => hasNotificationBar(page), { timeout: 10_000, message: `sign-in ${attempt} has no prompt` })
      .toBe(true);
    expect(await offeredPassword(context, page), `sign-in ${attempt}`).toBe(`a-changed-password-${attempt}X`);
    await page.close();
  }
});

// Absence can only be checked over a window. The calibration shows the prompt
// appears within about a second of a submit; give it five.
async function expectNoPromptAfterSubmit(page: Page) {
  await page.waitForTimeout(5000);
  expect(hasNotificationBar(page)).toBe(false);
}

// Product invariant: a one-time code is never offered as a password to save or
// update. Covers how sites actually build code fields.
for (const codePage of ["otp-tagged.html", "otp-masked.html", "otp-bare.html"]) {
  test(`never offers a one-time code as a password (${codePage})`, async ({
    context,
    extensionId,
  }, testInfo) => {
    const site = "https://login.example.test";
    await setUpSavedLogin(context, extensionId, userFor(codePage.replace(".html", ""), testInfo.repeatEachIndex), site);
    await proveSaveDetectorWorks(context, site);

    const page = await context.newPage();
    await page.goto(`${site}/${codePage}`);
    await waitForExtensionScan(context, page, codeFieldId[codePage]);
    await page.locator("input").first().fill("123456");
    await page.locator("button[type=submit]").click();
    await page.waitForURL(`${site}/signed-in.html`);
    await expectNoPromptAfterSubmit(page);
  });
}

// The way people actually meet code fields: password first, then the code page
// in the same tab, often with a code pasted right away. Upstream keeps a
// sign-in's form data for five seconds and merges a later username-less
// submission into it, which offers the code as a "changed password".
for (const codePage of ["otp-tagged.html", "otp-masked.html", "otp-bare.html"]) {
  test(`never offers the code from a two-step sign-in as a password (${codePage})`, async ({
    context,
    extensionId,
  }, testInfo) => {
    const site = "https://login.example.test";
    const user = userFor(`two-step-${codePage.replace(".html", "")}`, testInfo.repeatEachIndex);
    await setUpSavedLogin(context, extensionId, user, site);
    await proveSaveDetectorWorks(context, site);

    const page = await context.newPage();
    await page.goto(`${site}/login-then-code.html?next=${codePage}`);
    await waitForExtensionScan(context, page, "username");
    // The saved password, unchanged: nothing to offer at this step.
    await page.getByLabel("Username").fill("alice-example");
    await page.getByLabel("Password").fill("not-a-real-password-1");
    const passwordSubmittedAt = Date.now();
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(`${site}/${codePage}`);
    await waitForExtensionScan(context, page, codeFieldId[codePage]);
    await page.locator("input").first().fill("123456");
    await page.locator("button[type=submit]").click();
    // Only a code submitted inside upstream's five-second window can trigger
    // the merge. Slower than that, this test couldn't catch the bug at all.
    expect(Date.now() - passwordSubmittedAt).toBeLessThan(4500);
    await page.waitForURL(`${site}/signed-in.html`);
    await expectNoPromptAfterSubmit(page);
  });
}

// A passwordless sign-in shows the email and the code that was sent on one
// page, so the submission has a username and a short numeric secret, just like
// a sign-in with a PIN, and the value check above can't tell them apart. The
// extension knows the field by what the page calls it. The same page with a
// PIN still offers to save, which also shows a prompt would have appeared.
test("never offers the code from a passwordless sign-in as a password, but saves a PIN", async ({
  context,
  extensionId,
}, testInfo) => {
  const site = "https://login.example.test";
  await setUpSavedLogin(context, extensionId, userFor("passwordless", testInfo.repeatEachIndex), site);
  await proveSaveDetectorWorks(context, site);

  const page = await context.newPage();
  await page.goto(`${site}/email-code.html`);
  await waitForExtensionScan(context, page, "code");
  await page.getByLabel("Email").fill("alice@example.test");
  await page.getByLabel("Enter the 6-digit code we sent you").fill("123456");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${site}/signed-in.html`);
  await expectNoPromptAfterSubmit(page);
  await page.close();

  // Up to three tries, like the calibration: upstream's detector sometimes
  // misses a prompt on its own.
  for (let attempt = 1; ; attempt++) {
    const pin = await context.newPage();
    await pin.goto(`${site}/email-pin.html`);
    await waitForExtensionScan(context, pin, "pin");
    await pin.getByLabel("Email").fill("alice@example.test");
    await pin.getByLabel("PIN").fill("123456");
    await pin.getByRole("button", { name: "Sign in" }).click();
    const prompted = await expect
      .poll(() => hasNotificationBar(pin), { timeout: 10_000 })
      .toBe(true)
      .then(() => true)
      .catch(() => false);
    await pin.close();
    if (prompted) return;
    if (attempt === 3) throw new Error("No save prompt for a sign-in with a PIN in three tries.");
  }
});
