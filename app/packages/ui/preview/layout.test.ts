/**
 * What jsdom can't see, measured headless in Chromium and WebKit on the design preview: `npm run test:layout -w @runer/ui`.
 * Needs the Playwright browsers (`npx playwright install chromium webkit`). Sizes and positions only; how it looks is not tested.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, devices, webkit, type Browser, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { lowContrast } from './contrast.ts';

const LONG_NAME = 'W'.repeat(60);
const MIN_CONTRAST = 4.5; // WCAG AA
const THEMES = ['default', 'harbor', 'ember']; // appearance.svelte.ts, which only loads under Svelte
let server: ViteDevServer;
let browsers: Browser[];
let url: string;

before(async () => {
  server = await createServer({ configFile: new URL('./vite.config.ts', import.meta.url).pathname,
    server: { port: 0, strictPort: false }, // a free port, so parallel runs don't collide; `make design` keeps 5199
  });
  await server.listen();
  url = server.resolvedUrls!.local[0]!;
  browsers = await Promise.all([chromium.launch(), webkit.launch()]);
});

after(async () => {
  await Promise.all(browsers.map((b) => b.close()));
  await server.close();
});

async function open(engine: number, width: number, query = '', ready = 'nav'): Promise<Page> {
  const page = await browsers[engine]!.newPage({ viewport: { width, height: 800 } });
  await page.goto(url + query);
  await page.locator(ready).first().waitFor();
  return page;
}

/** Nothing sticks out sideways: the page doesn't scroll, and no element ends past the window. */
async function assertNoSideways(page: Page, where: string) {
  const over = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const out = [...document.querySelectorAll<HTMLElement>('body *')].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.right > width + 1 && getComputedStyle(el).position !== 'fixed' && el.closest('[aria-hidden="true"]') === null;
    });
    return { scrolls: document.documentElement.scrollWidth > width, out: out.slice(0, 3).map((e) => e.tagName + '.' + e.className) };
  });
  assert.deepEqual(over, { scrolls: false, out: [] }, where);
}

const openList = async (page: Page, name: string) => {
  await page.getByRole('button', { name }).first().click();
  await page.getByRole('heading', { name }).waitFor();
};

for (const [engine, name] of ['chromium', 'webkit'].entries()) {
  for (const width of [1100, 390]) {
    test(`${name} at ${width}: the chip in a new task row leaves the text alone and keeps the row's height`, async () => {
      const page = await open(engine, width);
      if (width < 700) await page.locator('.lists-tab').click();
      await openList(page, 'Weekend trip');
      const row = page.getByRole('textbox', { name: 'New task' }).last();
      await row.click();
      const height = (await row.boundingBox())!.height;
      await row.fill('Dentist 12/10');
      const chip = page.getByRole('button', { name: /^Date:/ });
      await chip.waitFor();
      assert.equal((await row.boundingBox())!.height, height);

      const { textEnd, chipStart } = await row.evaluate((el: HTMLTextAreaElement, c) => {
        const s = getComputedStyle(el);
        const ctx = document.createElement('canvas').getContext('2d')!;
        ctx.font = s.font;
        const left = el.getBoundingClientRect().left + parseFloat(s.paddingLeft);
        return { textEnd: left + ctx.measureText(el.value).width, chipStart: c!.getBoundingClientRect().left };
      }, await chip.elementHandle());
      assert.ok(chipStart >= textEnd, `chip at ${chipStart}, text ends at ${textEnd}`);
      await page.close();
    });
  }

  /** Where the tint sits against where the field draws the same words (its font measured on a canvas), in pixels. */
  const tintOffset = (field: HTMLTextAreaElement) => {
    const s = getComputedStyle(field);
    const ctx = document.createElement('canvas').getContext('2d')!;
    ctx.font = s.font;
    const mark = field.parentElement!.querySelector('mark')!;
    const before = field.value.slice(0, field.value.indexOf(mark.textContent!));
    const box = field.getBoundingClientRect();
    const m = mark.getBoundingClientRect();
    return {
      left: m.left - (box.left + parseFloat(s.paddingLeft) + ctx.measureText(before).width - field.scrollLeft),
      width: m.width - ctx.measureText(mark.textContent!).width,
      middle: (m.top + m.bottom) / 2 - (box.top + box.bottom) / 2,
      inside: m.right <= box.right + 1 && m.left >= box.left - 1,
    };
  };
  const near = (n: number, what: string, within = 1) => assert.ok(Math.abs(n) <= within, `${what} off by ${n}px`);

  for (const width of [1100, 390]) {
    test(`${name} at ${width}: the tint on a typed date lies under its words in the capture field, wrapped or not`, async () => {
      const page = await open(engine, width);
      const input = page.getByRole('textbox', { name: 'Add a task for today' });
      await input.click();
      await input.fill('Gym tomorrow 9:30');
      await page.locator('form mark').waitFor();
      const at = await input.evaluate(tintOffset);
      near(at.left, 'left');
      near(at.width, 'width');
      near(at.middle, 'middle', 2);
      assert.ok(at.inside, 'the tint is in the field');

      // Long enough to wrap: the field grows and the tint follows the date onto the last line.
      await input.fill(`${'Pick up the parcel at the post office '.repeat(width < 700 ? 2 : 4)}tomorrow`);
      const wrap = await input.evaluate((el: HTMLTextAreaElement) => {
        const box = el.getBoundingClientRect();
        const rects = el.parentElement!.querySelector('mark')!.getClientRects();
        const last = rects[rects.length - 1]!;
        const line = parseFloat(getComputedStyle(el).lineHeight);
        return { lines: Math.round((box.height - 18) / line), scrolls: el.scrollHeight - el.clientHeight, bottom: box.bottom - 9 - last.bottom, line };
      });
      assert.ok(wrap.lines > 1, `the field wraps (${wrap.lines} lines)`);
      near(wrap.scrolls, 'the text scrolls inside the field');
      near(wrap.bottom, 'tint on the last line', wrap.line / 2);
      await page.close();
    });

    test(`${name} at ${width}: the tint on a typed date lies under its words in a new task row, wrapped or not`, async () => {
      const page = await open(engine, width);
      if (width < 700) await page.locator('.lists-tab').click();
      await openList(page, 'Weekend trip');
      const row = page.getByRole('textbox', { name: 'New task' }).last();
      await row.click();
      await row.fill('Dentist 12/10 bring the forms');
      await page.locator('.draft mark').waitFor();
      const at = await row.evaluate(tintOffset);
      near(at.left, 'left');
      near(at.width, 'width');
      near(at.middle, 'middle', 2);

      // Long enough to wrap: the layer wraps the same way, so the date on the last line is tinted there.
      await row.fill(`${'Pick up the parcel at the post office '.repeat(width < 700 ? 2 : 4)}tomorrow`);
      const wrap = await row.evaluate((el: HTMLTextAreaElement) => {
        const layer = el.parentElement!.querySelector('.marks')!.getBoundingClientRect();
        const box = el.getBoundingClientRect();
        const rects = el.parentElement!.querySelector('mark')!.getClientRects();
        const last = rects[rects.length - 1]!;
        const line = parseFloat(getComputedStyle(el).lineHeight);
        return { lines: Math.round((box.height - 6) / line), height: layer.height - box.height, bottom: box.bottom - 3 - last.bottom, line };
      });
      assert.ok(wrap.lines > 1, `the row wraps (${wrap.lines} lines)`);
      near(wrap.height, 'layer height');
      near(wrap.bottom, 'tint on the last line', wrap.line / 2);
      await page.close();
    });
  }

  test(`${name}: Help in a narrow window fits, and its back button returns to Settings`, async () => {
    const page = await open(engine, 390);
    await page.locator('.settings-tab').click();
    await page.getByRole('button', { name: 'Open Help' }).click();
    await page.getByRole('heading', { name: 'Help' }).waitFor();
    await assertNoSideways(page, 'Help');
    await page.getByRole('main').getByRole('button', { name: 'Settings' }).click();
    await page.getByRole('heading', { name: 'Settings' }).waitFor();
    await page.close();
  });

  for (const width of [1100, 390]) {
    test(`${name} at ${width}: a 60-character name without spaces doesn't break the layout`, async () => {
      const page = await open(engine, width, `?member=${LONG_NAME}`);
      if (width < 700) await page.locator('.lists-tab').click();
      await openList(page, 'Weekend trip');
      await assertNoSideways(page, 'the list');
      await page.getByRole('button', { name: 'Share' }).click();
      await page.getByRole('dialog').waitFor();
      await assertNoSideways(page, 'the share dialog');
      await page.close();
    });

    test(`${name} at ${width}: a 60-character name fits the join notice and the Join screen`, async () => {
      const page = await open(engine, width, `?member=${LONG_NAME}`);
      await page.getByRole('status').filter({ hasText: 'joined' }).waitFor();
      await assertNoSideways(page, 'the join notice');
      await page.close();
      const join = await open(engine, width, `?join&member=${LONG_NAME}`, 'h1');
      await join.getByRole('button', { name: 'Join' }).waitFor();
      await assertNoSideways(join, 'the Join screen');
      await join.close();
    });

    test(`${name} at ${width}: the new account key fits, and only its button closes it`, async () => {
      const page = await open(engine, width, '?key');
      const dialog = page.getByRole('alertdialog', { name: 'Your account key' });
      await assertNoSideways(page, 'the new account key');
      await page.keyboard.press('Escape');
      await page.mouse.click(2, 400);
      assert.equal(await dialog.count(), 1, 'Escape and a press outside leave it open');
      await dialog.getByRole('button', { name: 'I’ve written them down' }).click();
      assert.equal(await dialog.count(), 0);
      await page.close();
    });

    test(`${name} at ${width}: the new-device notice fits, and its button and Dismiss work`, async () => {
      const page = await open(engine, width, '?device');
      const notice = page.getByRole('alert').filter({ hasText: 'A new device signed in' });
      await notice.waitFor();
      await assertNoSideways(page, 'the new-device notice');
      await page.getByRole('button', { name: 'Change account key' }).click();
      await page.getByRole('heading', { name: 'Settings' }).waitFor();
      await page.getByRole('button', { name: 'Dismiss' }).click();
      await notice.waitFor({ state: 'detached' });
      await page.close();
    });

    test(`${name} at ${width}: the hint that reminders can't show fits; with prompt it asks and goes, with denied it dismisses`, async () => {
      const ask = await open(engine, width, '?hint=prompt');
      const hint = ask.getByRole('status').filter({ hasText: 'Reminders can’t show' });
      await hint.waitFor();
      await assertNoSideways(ask, 'the reminder hint');
      assert.equal(await hint.getByRole('button', { name: 'Dismiss' }).count(), 0);
      await ask.getByRole('button', { name: 'Allow notifications' }).click();
      await hint.waitFor({ state: 'detached' });
      await ask.close();

      const off = await open(engine, width, '?hint=denied');
      const denied = off.getByRole('status').filter({ hasText: 'Reminders can’t show' });
      await denied.getByRole('button', { name: 'Open Settings' }).waitFor();
      await assertNoSideways(off, 'the reminder hint, denied');
      await denied.getByRole('button', { name: 'Dismiss' }).click();
      await denied.waitFor({ state: 'detached' });
      await off.close();
    });

    test(`${name} at ${width}: Settings has two columns on a wide window and one on a narrow one`, async () => {
      const page = await open(engine, width);
      await page.locator('.settings-tab').click();
      const columns = await page.locator('main section').first().evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length);
      assert.equal(columns, width < 700 ? 1 : 2);
      await page.close();
    });
  }

  test(`${name}: the sidebar has its rings, add and search, and the join hint isn't cut off`, async () => {
    const page = await open(engine, 1100);
    const nav = page.getByRole('navigation');
    assert.ok((await nav.locator('.mine svg').count()) > 0);
    assert.ok(await nav.getByRole('button', { name: 'Search' }).isVisible());
    await nav.getByRole('button', { name: 'Add a list' }).click();
    const hint = nav.getByText('Or paste an invite link to join a list.');
    await hint.waitFor();
    const fits = await hint.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const side = el.closest('nav')!.getBoundingClientRect();
      return el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight && r.left >= side.left && r.right <= side.right;
    });
    assert.equal(fits, true);
    await page.close();
  });
}

for (const theme of THEMES) {
  for (const mode of ['light', 'dark']) {
    test(`${theme} ${mode}: text stands out from its background`, async () => {
      const page = await browsers[0]!.newPage({ viewport: { width: 1100, height: 800 } });
      await page.addInitScript((a) => localStorage.setItem('runer.appearance', a), JSON.stringify({ theme, mode }));
      await page.goto(`${url}?member=Anna`);
      await page.locator('nav').first().waitFor();
      const faint: Record<string, string[]> = {};
      faint.today = await page.evaluate(lowContrast, MIN_CONTRAST);
      await openList(page, 'Weekend trip');
      faint.list = await page.evaluate(lowContrast, MIN_CONTRAST);
      await page.getByRole('navigation').getByRole('button', { name: 'Settings' }).click();
      await page.getByRole('heading', { name: 'Settings' }).waitFor();
      faint.settings = await page.evaluate(lowContrast, MIN_CONTRAST);
      await page.getByRole('navigation').getByRole('button', { name: 'Help' }).click();
      await page.getByRole('heading', { name: 'Help' }).waitFor();
      faint.help = await page.evaluate(lowContrast, MIN_CONTRAST);
      assert.deepEqual(faint, { today: [], list: [], settings: [], help: [] });
      await page.close();
    });
  }
}

for (const [engine, name] of ['Chromium', 'WebKit'].entries()) {
  test(`${name}: a paste over the text limit is refused with a message that fits, and one that fits goes in`, async () => {
    const page = await open(engine, 320, '?unsynced=inbox');
    await page.getByRole('button', { name: 'Inbox' }).first().click();
    await page.getByText('Some changes here couldn’t be synced. They are only on this device.').waitFor();
    const field = page.getByLabel('New task');
    await field.click();
    // The browser's own copy and paste, from a field outside the app.
    const paste = async (n: number) => {
      await page.evaluate((length) => {
        const from = document.createElement('textarea');
        from.value = 'x'.repeat(length);
        document.body.append(from);
        from.select();
        document.execCommand('copy');
        from.remove();
      }, n);
      await field.focus();
      await page.keyboard.press('ControlOrMeta+V');
    };
    await paste(100_001);
    await page.getByRole('alert').getByText('Text can be up to 100,000 characters.').waitFor();
    assert.equal(await field.inputValue(), '');
    await assertNoSideways(page, 'with the message');
    const box = (await page.getByRole('alert').boundingBox())!;
    assert.ok(box.x >= 0 && box.x + box.width <= 320, 'the message fits');
    await paste(12);
    assert.equal(await field.inputValue(), 'x'.repeat(12));
    await page.close();
  });
}

for (const [engine, name] of ['chromium', 'webkit'].entries()) {
  test(`${name}: the block menu closes with Escape and with a press elsewhere`, async () => {
    const page = await open(engine, 1100);
    await openList(page, 'Weekend trip');
    const row = page.locator('.row.line').first();
    const menu = row.getByRole('listbox');
    for (const leave of [() => page.keyboard.press('Escape'), () => page.getByRole('heading', { name: 'Weekend trip' }).click({ position: { x: 1, y: 1 } }), () => page.mouse.click(1095, 700)]) {
      await row.hover();
      await row.locator('.badge').click();
      await menu.waitFor();
      await leave();
      await menu.waitFor({ state: 'detached', timeout: 2000 });
      await page.keyboard.press('Escape'); // out of a rename the heading press started
    }
    await page.close();
  });

  test(`${name} at 760: an open task hides the sidebar and leaves the titles room`, async () => {
    const page = await open(engine, 760, '?offline');
    await openList(page, 'Weekend trip');
    const title = page.locator('.row.task:not(.draft) textarea').first();
    await title.click();
    await page.locator('aside').waitFor();
    assert.equal(await page.getByRole('navigation').isVisible(), false);
    assert.ok((await title.boundingBox())!.width > 100, `title is ${(await title.boundingBox())!.width}px`);
    assert.ok(await page.getByRole('status').filter({ hasText: 'Offline' }).isVisible(), 'the offline status stays');
    await assertNoSideways(page, 'a task open in a narrow window');
    await page.locator('aside').getByRole('button', { name: 'Close' }).click();
    assert.ok(await page.getByRole('navigation').isVisible());
    await page.close();
  });

  test(`${name} at 390: the page behind an open task can't be reached`, async () => {
    const page = await open(engine, 390);
    await page.locator('.lists-tab').click();
    await openList(page, 'Weekend trip');
    await page.locator('.row.task:not(.draft) textarea').first().click();
    await page.locator('aside').waitFor();
    assert.equal(await page.locator('nav[inert], main[inert]').count(), 2);
    await page.locator('aside').getByRole('button', { name: 'Close' }).click();
    assert.equal(await page.locator('nav[inert], main[inert]').count(), 0);
    await page.close();
  });

  test(`${name}: a dialog keeps Tab inside, Escape closes the top one, and focus goes back`, async () => {
    const page = await open(engine, 1100);
    await openList(page, 'Weekend trip');
    const opener = page.getByRole('button', { name: 'Share', exact: true });
    await opener.click();
    const share = page.getByRole('dialog', { name: 'Share “Weekend trip”' });
    const focusIn = () => share.evaluate((el) => el === document.activeElement || el.contains(document.activeElement) || document.activeElement === document.body);
    assert.ok(await share.evaluate((el) => el === document.activeElement), 'focus starts on the dialog');
    for (let i = 0; i < 25; i++) {
      await page.keyboard.press('Tab');
      assert.ok(await focusIn(), `Tab ${i} left the dialog`);
    }
    const remove = share.getByRole('button', { name: 'Remove' }).first();
    await remove.click();
    const ask = page.getByRole('alertdialog');
    assert.ok(await ask.getByRole('button', { name: 'Cancel' }).evaluate((el) => el === document.activeElement), 'a question starts on Cancel');
    await page.keyboard.press('Escape');
    await ask.waitFor({ state: 'detached' });
    assert.equal(await share.count(), 1);
    assert.ok(await remove.evaluate((el) => el === document.activeElement), 'back on Remove');
    await page.keyboard.press('Escape');
    await share.waitFor({ state: 'detached' });
    assert.ok(await opener.evaluate((el) => el === document.activeElement), 'back on Share');
    await page.close();
  });
}

test('the block menu opens by the badge of a long paragraph, a typed / under the row, and upwards without room below', async () => {
  const page = await open(0, 390);
  page.setDefaultTimeout(5000);
  await page.locator('.lists-tab').click();
  await openList(page, 'Weekend trip');
  const row = page.locator('.row.line').first();
  const box = async (l: ReturnType<Page['locator']>) => (await l.boundingBox())!;
  const rowBox = await box(row);
  assert.ok(rowBox.height > 45, `the paragraph wraps (${rowBox.height}px)`);

  // From the badge: right under it, not under the whole paragraph.
  await row.hover();
  await row.locator('.badge').click();
  let menu = row.getByRole('listbox');
  const badge = await box(row.locator('.badge'));
  const under = await box(menu);
  assert.ok(Math.abs(under.y - (badge.y + badge.height)) < 12, `menu at ${under.y}, badge ends ${badge.y + badge.height}`);
  assert.ok(under.y < rowBox.y + rowBox.height - 10, 'inside the paragraph, not under it');
  assert.ok(await menu.getByRole('option', { name: 'Delete' }).isVisible());
  await page.keyboard.press('Escape');

  // Typed /: under the row.
  await row.locator('textarea, .text').first().click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('/');
  menu = row.getByRole('listbox');
  const typed = await box(menu);
  const rowNow = await box(row);
  assert.ok(Math.abs(typed.y - (rowNow.y + rowNow.height)) < 12, `typed menu at ${typed.y}, row ends ${rowNow.y + rowNow.height}`);
  assert.equal(await menu.getByRole('option', { name: 'Delete' }).count(), 0);
  await page.keyboard.press('Escape');
  await page.close();

  // No room below: it opens upwards, and stays inside the window.
  const short = await browsers[0]!.newPage({ viewport: { width: 390, height: 520 } });
  short.setDefaultTimeout(5000);
  await short.goto(url);
  await short.locator('.lists-tab').click();
  await openList(short, 'Weekend trip');
  const last = short.locator('.row.line').last();
  // Room to scroll, so the row can sit near the bottom of the window.
  await short.addStyleTag({ content: 'body::after { content: ""; display: block; height: 1200px; }' });
  await last.evaluate((el) => {
    const scroller = [document.scrollingElement!, ...document.querySelectorAll<HTMLElement>('main, .content, section')].find((e) => e.scrollHeight > e.clientHeight)!;
    scroller.scrollBy(0, el.getBoundingClientRect().top - (window.innerHeight - 90));
  });
  await last.hover();
  await last.locator('.badge').click();
  const up = await box(last.getByRole('listbox'));
  const lastBadge = await box(last.locator('.badge'));
  assert.ok(up.y + up.height <= lastBadge.y + 1, `menu ends ${up.y + up.height}, badge starts ${lastBadge.y}`);
  assert.ok(up.y >= 0, `menu starts at ${up.y}`);
  await short.close();
});

test('on an iPhone: the drag handles and the calendar stay on screen', async () => {
  const context = await browsers[1]!.newContext(devices['iPhone 15']);
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(url);
  await page.locator('.lists-tab').click();
  await openList(page, 'Weekend trip');
  const handle = (await page.locator('.grip').first().boundingBox())!;
  assert.ok(handle.x >= 0, `handle at ${handle.x}`);
  await assertNoSideways(page, 'the list');
  await page.locator('.row.task textarea').first().click();
  await page.getByRole('button', { name: /^Date:/ }).first().click();
  await assertNoSideways(page, 'the calendar');
  await context.close();
});

/** An iPhone page on the design preview, in WebKit. */
async function phone(query = '') {
  const context = await browsers[1]!.newContext(devices['iPhone 15']);
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(url + query);
  await page.locator('nav').first().waitFor();
  return { context, page };
}

test('on an iPhone: a row in Today has its title above its date and list, and a long list name is clipped', async () => {
  const { context, page } = await phone();
  const row = page.locator('li:has(.where)').first();
  const title = (await row.locator('.title').boundingBox())!;
  const where = (await row.locator('.where').boundingBox())!;
  assert.ok(where.y >= title.y + title.height - 1, `list at ${where.y}, title ends ${title.y + title.height}`);
  assert.ok(where.y - (title.y + title.height) <= 2, `a gap of ${where.y - (title.y + title.height)}px under the title`);
  const middle = async (selector: string) => {
    const box = (await row.locator(selector).boundingBox())!;
    return box.y + box.height / 2;
  };
  for (const part of ['.grip', 'input[type=checkbox]']) {
    const off = (await middle(part)) - (title.y + title.height / 2);
    assert.ok(Math.abs(off) <= 2, `${part} is ${off}px off the title's middle`);
  }
  const whole = (await row.boundingBox())!;
  const list = (await row.locator('.where').boundingBox())!;
  assert.ok(Math.abs(list.x + list.width - (whole.x + whole.width)) <= 1, `list ends at ${list.x + list.width}, row at ${whole.x + whole.width}`);
  await row.locator('.name').evaluate((el, name) => (el.textContent = name), LONG_NAME);
  assert.ok(await row.locator('.name').evaluate((el) => el.scrollWidth > el.clientWidth), 'the name is clipped');
  await assertNoSideways(page, 'Today');
  assert.equal(await page.locator('kbd:visible').count(), 0);
  await context.close();
});

test('on an iPhone: the checkbox or badge takes nothing of the drag handle, which has its row to itself and lights it up at once', async () => {
  const { context, page } = await phone();
  const areas = () =>
    page.locator('.grip').evaluateAll((grips) =>
      grips.flatMap((g) => {
        const r = g.getBoundingClientRect();
        const [x, y] = [r.left + r.width / 2, r.top + r.height / 2];
        const on = (px: number, py: number) => g.contains(document.elementFromPoint(px, py));
        if (r.bottom > window.innerHeight - 120) return []; // under the tab bar
        const reach = (dx: number, dy: number) => {
          let n = 0;
          while (n < 60 && on(x + dx * (n + 1), y + dy * (n + 1))) n++;
          return n;
        };
        const row = g.closest('.row, li')!;
        const control = row.querySelector('input[type=checkbox], .badge')!;
        const c = control.getBoundingClientRect();
        const free = [c.left + 1, c.left + c.width / 2, c.right - 1].every((px) => document.elementFromPoint(px, c.top + c.height / 2) === control);
        return [{ row: row.className, width: reach(-1, 0) + reach(1, 0), height: reach(0, -1) + reach(0, 1), task: control.tagName === 'INPUT', free }];
      }),
    );
  const check = async (where: string) => {
    const all = await areas();
    assert.ok(all.some((a) => a.task), `${where}: no task measured`);
    for (const a of all) {
      assert.ok(a.width >= 34, `${where}, ${a.row}: ${a.width} wide`);
      assert.ok(a.height >= (a.task ? 38 : 28), `${where}, ${a.row}: ${a.height} high`);
      assert.ok(a.free, `${where}, ${a.row}: the handle covers its checkbox or badge`);
    }
  };
  /** A finger beside the dots, still in the handle's area: its row changes before it moves. */
  const lights = async (row: string) => {
    const grip = page.locator(`${row} .grip`).first();
    const r = (await grip.boundingBox())!;
    const before = await page.locator(row).first().evaluate((el) => getComputedStyle(el).backgroundColor);
    const at = { clientX: r.x - 5, clientY: r.y + r.height / 2, button: 0, pointerType: 'touch', bubbles: true };
    await grip.dispatchEvent('pointerdown', at);
    const dragged = page.locator(`${row}.dragged`);
    assert.equal(await dragged.count(), 1);
    assert.notEqual(await dragged.evaluate((el) => getComputedStyle(el).backgroundColor), before);
    await grip.dispatchEvent('pointerup', at);
    assert.equal(await dragged.count(), 0);
  };
  await check('Today');
  await lights('li:has(.grip)');
  await page.locator('.lists-tab').click();
  await openList(page, 'Weekend trip');
  await check('a list');
  await lights('.row.task:has(.grip)');
  await context.close();
});

test('on an iPhone: handles show without a touch, and opening a task leaves no field in focus behind it', async () => {
  const { context, page } = await phone();
  await page.locator('.lists-tab').click();
  await openList(page, 'Weekend trip');
  const opacity = await page.locator('.row .gutter').evaluateAll((els) => els.map((el) => getComputedStyle(el).opacity));
  assert.deepEqual([...new Set(opacity)], ['1']);
  await page.locator('.row.task textarea').first().tap();
  await page.getByRole('button', { name: /^Date:/ }).first().waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'BODY');
  await context.close();
});

test('on an iPhone: no two calendar days share a touch area, and the calendar can be scrolled to its end', async () => {
  const { context, page } = await phone();
  await page.setViewportSize({ width: 320, height: 568 });
  await page.locator('.lists-tab').click();
  await openList(page, 'Weekend trip');
  await page.locator('.row.task textarea').first().tap();
  await page.getByRole('button', { name: /^Date:/ }).first().tap();
  // Every day answers at its corners and middle: no neighbour's area lies over it.
  const wrong = await page.locator('.day').evaluateAll((days) =>
    days.flatMap((day) => {
      day.scrollIntoView({ block: 'center' });
      const r = day.getBoundingClientRect();
      const points = [[r.width / 2, r.height / 2], [3, r.height / 2], [r.width - 3, r.height / 2], [r.width / 2, 3], [r.width / 2, r.height - 3]];
      return points.filter(([x, y]) => document.elementFromPoint(r.x + x!, r.y + y!)?.closest('.day') !== day).map(() => day.getAttribute('aria-label'));
    }),
  );
  assert.deepEqual(wrong, []);
  assert.ok((await page.locator('.day').first().boundingBox())!.height >= 44);
  const addTime = page.getByRole('button', { name: /time/i }).last();
  await addTime.scrollIntoViewIfNeeded();
  await addTime.tap({ trial: true });
  await context.close();
});

test('on an iPhone: the offline bar leaves the way back free', async () => {
  const { context, page } = await phone('?offline');
  await page.locator('.lists-tab').tap();
  await openList(page, 'Weekend trip');
  const bar = (await page.locator('.sync.off').boundingBox())!;
  const back = (await page.getByRole('main').getByRole('button', { name: 'Lists' }).first().boundingBox())!;
  assert.ok(back.y >= bar.y + bar.height, `back at ${back.y}, bar ends ${bar.y + bar.height}`);
  await context.close();
});
