// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { expect, type Page } from '@playwright/test';
import type { Env } from '../environment/env-file.js';
import { note, step } from '../playwright/test-log.js';
import { Table } from './table.js';

// Where the plugin registers its views, and its entry in Headlamp's sidebar.
export const PLUGIN_ROUTE = '/workload-map';
const SIDEBAR_LABEL = 'Workload Map';

export interface WorkloadRef {
  group: string;
  version: string;
  kind: string;
  namespace: string;
  name: string;
}

// Headlamp, as a user moves through it. A test opens the clusters it needs by
// URL, so none depends on the markup of the Home page. One test goes through the
// chooser the way a user does.
export class HeadlampApp {
  constructor(readonly page: Page, readonly env: Env) {}

  clusterName(key: string): string {
    const cluster = this.env.clusters[key];
    if (!cluster) {
      throw new Error(`env.json has no cluster "${key}"`);
    }
    return cluster.name;
  }

  // The URL is the selection: /c/<cluster>/... opens one cluster and /c/<a>+<b>/...
  // joins several, with the first one as the current cluster.
  url(keys: string[], path: string): string {
    const clusters = keys.map(key => encodeURIComponent(this.clusterName(key))).join('+');
    return `/c/${clusters}${path}`;
  }

  async openWorkloads(...keys: string[]): Promise<Table> {
    return step(`open Workloads (${keys.join(', ')})`, async () => {
      await this.page.goto(this.url(keys, `${PLUGIN_ROUTE}/workloads`));
      return new Table(this.page);
    });
  }

  // The Workload Details page of one workload, by the fields of its route. An
  // empty API group, and the empty namespace of a cluster-scoped workload, are
  // written as "_", as the plugin writes them.
  async openWorkload(key: string, ref: WorkloadRef): Promise<void> {
    const segments = [
      this.clusterName(key),
      ref.group || '_',
      ref.version,
      ref.kind,
      ref.namespace || '_',
      ref.name,
    ].map(encodeURIComponent);
    await step(`open Workload Details (${key}: ${ref.kind} ${ref.namespace}/${ref.name})`, () =>
      this.page.goto(this.url([key], `${PLUGIN_ROUTE}/workloads/${segments.join('/')}`))
    );
  }

  async openDefinitions(...keys: string[]): Promise<Table> {
    return step(`open Definitions (${keys.join(', ')})`, async () => {
      await this.page.goto(this.url(keys, `${PLUGIN_ROUTE}/definitions`));
      return new Table(this.page);
    });
  }

  // The cluster chooser: connect each cluster on the Home page, tick the ones
  // wanted, and view them.
  async selectClusters(...keys: string[]): Promise<void> {
    await step(`select clusters in the chooser (${keys.join(', ')})`, () =>
      this.chooseClusters(keys)
    );
  }

  private async chooseClusters(keys: string[]): Promise<void> {
    await this.page.goto('/');
    for (const key of keys) {
      const row = this.page.getByRole('row').filter({
        has: this.page.getByRole('link', { name: this.clusterName(key), exact: true }),
      });
      // The status shows a moment after the name, so wait for either state
      // before deciding whether the cluster still has to be connected.
      const connect = row.getByText('Connect', { exact: true });
      const active = row.getByText('Active', { exact: true });
      await expect(connect.or(active)).toBeVisible();
      if (await connect.isVisible()) {
        note(`connect ${key}`);
        await connect.click();
      }
      await expect(active).toBeVisible();
      // The checkbox is controlled by the table, so it is clicked and then
      // checked, instead of check(), which gives up before the table updates.
      const checkbox = row.getByRole('checkbox');
      await expect(checkbox).not.toBeChecked();
      await checkbox.click();
      await expect(checkbox).toBeChecked();
    }
    await this.page.getByRole('button', { name: 'View Clusters' }).click();
    await expect(this.page).toHaveURL(/\/c\//);
  }

  async navigateToWorkloads(): Promise<Table> {
    return step('open Workloads from the sidebar', async () => {
      await this.page.getByRole('navigation').getByText(SIDEBAR_LABEL, { exact: true }).click();
      await expect(this.page).toHaveURL(new RegExp(`${PLUGIN_ROUTE}/workloads`));
      return new Table(this.page);
    });
  }
}
