// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { expect, type Locator, type Page, test } from '@playwright/test';
import { note, step } from '../playwright/test-log.js';
import { waitFor } from '../utils/poll.js';

export type Row = Record<string, string>;

const MAX_TRY_AGAIN = 3;

// The range label of the pager, such as "1-15 of 200". Material React Table
// formats the numbers for the locale, so "991-1,005 of 1,020" matches too.
const PAGER = /^[\d,.\s]+[-\u2013][\d,.\s]+ of [\d,.\s]+$/;

// The messages the plugin's tables show in place of a table when a load
// succeeds with no rows.
const EMPTY =
  /^(No workloads found\.|No workloads to show: .*|No definitions found\.|Select a cluster to list definitions\.)$/;

// A Headlamp table, read the way a user sees it.
export class Table {
  constructor(readonly page: Page) {}

  private get rows() {
    return this.page.locator('main tbody tr');
  }

  // The row of the current page whose name link is the given workload.
  row(workload: string): Locator {
    return this.rows.filter({ has: this.page.getByRole('link', { name: workload, exact: true }) });
  }

  // The chips of a row's status cell, worst first. A linked definition sits in
  // the same cell, so lines naming one of `definitions` are left out.
  statusChips(row: Row, definitions: Iterable<string> = []): string[] {
    const skip = new Set(definitions);
    return row['Status']
      .split('\n')
      .map(line => line.trim())
      .filter(line => line && !line.startsWith('Definition:') && !skip.has(line));
  }

  // The text of the tooltip of a row's button, such as a Ready label, on
  // whichever page holds the row. Paging leaves the mouse on a pager button,
  // whose own tooltip can still be open, so the mouse moves away first. After
  // the read it moves away again, so the next tooltip is read alone.
  async tooltip(rowText: string, label: string): Promise<string> {
    return step(`read the ${label} tooltip of ${rowText}`, async () => {
      const row = await this.findOnPages(() => this.rows.filter({ hasText: rowText }));
      const tip = this.page.getByRole('tooltip');
      await this.page.mouse.move(0, 0);
      await expect(tip).toHaveCount(0);
      await row.getByRole('button', { name: label }).hover();
      await expect(tip).toBeVisible();
      const text = await tip.innerText();
      note(`tooltip: ${text.replace(/\n/g, ' | ')}`);
      await this.page.mouse.move(0, 0);
      await expect(tip).toHaveCount(0);
      return text;
    });
  }

  async headers(): Promise<string[]> {
    await this.page.locator('main thead th').first().waitFor();
    return (await this.page.locator('main thead th').allInnerTexts()).map(text =>
      text.split('\n')[0].trim()
    );
  }

  private async readPage(headers: string[]): Promise<Row[]> {
    const cells = await this.rows.evaluateAll(rows =>
      rows.map(row => [...row.querySelectorAll('td')].map(cell => (cell as HTMLElement).innerText))
    );
    return cells.map(row => Object.fromEntries(headers.map((header, i) => [header, row[i] ?? ''])));
  }

  private async pagerText(): Promise<string> {
    const pager = await this.page.locator('main').getByText(PAGER).allInnerTexts();
    return pager[0] ?? '';
  }

  // Whether the table loaded with no rows: Headlamp then shows a message in
  // place of the table.
  async isEmpty(): Promise<boolean> {
    return (await this.page.locator('main').getByText(EMPTY).count()) > 0;
  }

  // The table shows 15 rows at a time, so a read walks every page from the first
  // one and returns one object per row, keyed by the column header.
  async read(): Promise<Row[]> {
    return step('read the table', async () => {
      if ((await this.page.locator('main table').count()) === 0 && (await this.isEmpty())) {
        note('no rows: the table shows its empty message');
        return [];
      }
      const headers = await this.headers();
      await this.firstPage();
      const all: Row[] = [];
      for (let page = 1; ; page++) {
        all.push(...(await this.readPage(headers)));
        if (!(await this.turn('next'))) {
          note(`${all.length} rows on ${page} page(s); columns: ${headers.join(', ')}`);
          return all;
        }
      }
    });
  }

  // The row of a workload on whichever page holds it. row() only searches the
  // page shown, which read() leaves on the last one.
  async findRow(workload: string): Promise<Locator> {
    return step(`find the row of ${workload}`, async () => {
      const row = await this.findOnPages(() => this.row(workload));
      note(`rows found: ${await row.count()}`);
      return row;
    });
  }

  private async findOnPages(row: () => Locator): Promise<Locator> {
    await this.firstPage();
    for (;;) {
      const found = row();
      if ((await found.count()) > 0 || !(await this.turn('next'))) {
        return found;
      }
    }
  }

  private async firstPage(): Promise<void> {
    while (await this.turn('previous')) {
      // Each turn waits for its page.
    }
  }

  // Shows the previous or next page, if there is one. A table with one page has
  // no pager, so the button is checked, not awaited. A turn is done when the
  // pager shows another range, so a read never sees the page it just left.
  private async turn(direction: 'previous' | 'next'): Promise<boolean> {
    const button = this.page.getByRole('button', { name: `Go to ${direction} page` });
    if ((await button.count()) === 0 || !(await button.isEnabled())) {
      return false;
    }
    const before = await this.pagerText();
    await button.click();
    await expect.poll(() => this.pagerText()).not.toBe(before);
    return true;
  }

  // Headlamp shows a Try Again page when its authentication probe fails twice. A
  // user would press the button, so the helper does too, but at most three times
  // in a test, whatever tables it opens. Each press is an annotation on the test
  // and a fourth fails it, so a real regression does not hide behind retries.
  private async pressTryAgain(): Promise<void> {
    const tryAgain = this.page.getByRole('button', { name: 'Try Again' });
    if ((await tryAgain.count()) === 0) {
      return;
    }
    const annotations = test.info().annotations;
    const presses = annotations.filter(entry => entry.type === 'try-again').length + 1;
    annotations.push({ type: 'try-again', description: `press ${presses}` });
    note(`Headlamp shows Try Again: press ${presses} of ${MAX_TRY_AGAIN}`);
    if (presses > MAX_TRY_AGAIN) {
      throw new Error(`Headlamp showed Try Again ${presses} times`);
    }
    await tryAgain.click();
    await this.page.waitForTimeout(3000);
  }

  // Whether the plugin still shows its loading state.
  async isLoading(): Promise<boolean> {
    return (await this.page.locator('main [role="progressbar"]').count()) > 0;
  }

  // The plugin keeps its loading state on, and withholds every row, until each
  // expected kind of each selected cluster has reported rows or an error. The end
  // of that state means no row can still arrive.
  async waitUntilLoaded(timeoutMs = 60_000): Promise<void> {
    await step('wait until the table loads', async () => {
      let last = '';
      await waitFor('the table to load', timeoutMs, 500, async () => {
        await this.pressTryAgain();
        const loading = await this.isLoading();
        const table = await this.page.locator('main table').count();
        const empty = await this.isEmpty();
        const seen = `loading: ${loading}, tables: ${table}, empty: ${empty}`;
        // Only changes, so a long wait stays short in the log.
        if (seen !== last) {
          note(seen);
          last = seen;
        }
        return !loading && (table > 0 || empty) ? undefined : seen;
      });
    });
  }

  async showFilters(): Promise<void> {
    await step('show the filters', () =>
      this.page.getByRole('button', { name: 'Show/Hide filters' }).click()
    );
  }

  async filterOptions(column: string): Promise<string[]> {
    return step(`read the ${column} filter options`, async () => {
      await this.page.getByRole('combobox', { name: `Filter by ${column}` }).click();
      // The menu renders in a portal after the click, and allInnerTexts does not wait.
      await expect(this.page.getByRole('listbox')).toBeVisible();
      const options = await this.page.getByRole('option').allInnerTexts();
      // The first entry is the placeholder, not a value.
      const values = options.filter(text => text !== `Filter by ${column}`);
      note(`options: ${values.join(', ')}`);
      // An open menu hides the rest of the page from roles, so the pager and the
      // other filters could not be found while it stays open.
      await this.page.keyboard.press('Escape');
      await expect(this.page.getByRole('listbox')).toHaveCount(0);
      return values;
    });
  }

  // The pager range and the number of rows shown. A filter that removes rows
  // changes the pager of a paged table, and the row count of a table too small
  // to have a pager.
  private async shown(): Promise<string> {
    return `pager: ${(await this.pagerText()) || '(none)'}, rows shown: ${await this.rows.count()}`;
  }

  // Done when the rows shown change, so a read that follows never sees the
  // rows from before the filter. Every filter the tests choose removes rows.
  async chooseFilterOption(column: string, option: string): Promise<void> {
    await step(`choose the ${column} filter option ${option}`, async () => {
      const before = await this.shown();
      note(`before: ${before}`);
      await this.page.getByRole('combobox', { name: `Filter by ${column}` }).click();
      await this.page.getByRole('option', { name: option, exact: true }).click();
      await this.page.keyboard.press('Escape');
      await expect(this.page.getByRole('listbox')).toHaveCount(0);
      await expect.poll(() => this.shown()).not.toBe(before);
      note(`after: ${await this.shown()}`);
    });
  }
}
